/**
 * The Store: the operations a Host uses to query and change a World
 * (spec/store.md), at parity with `odgn_ecs` (Hero World ADR 0019).
 *
 * The functions here check every operation, then hand it to the World's
 * storage backend (`./backend.ts`, ADR 0005). The SQLite backend, in
 * `@odgn/ecs-sqlite`, holds a World in the layout `spec/storage.md` gives, which
 * `odgn_ecs` also reads and writes.
 *
 * `World` keeps pending changes and proxies on top of these functions, and
 * writes through them on flush.
 */
import type {
  Data,
  Eid,
  HostKey,
  HostKeyType,
  HostScanOptions,
  Op,
  StoreBackend,
  StoreCondition,
  StoreOrder,
  StoreQuery
} from './backend';
import { changeEntry, type ChangeSetEntry } from './changes';
import {
  changes,
  defaultValue,
  normalise,
  toJSON,
  validate,
  type Component
} from './component';
import { StoreError } from './error';
import { normaliseWorldId } from './format';
import { checkJsonValue } from './json';
import { memoryBackend } from './memory';
import { createDeletionClosure } from './subscriptions';
import { StoreTransactions } from './transactions';

export type { ChangeSetEntry } from './changes';
export {
  CATALOGUE_VERSION,
  exportCatalogue,
  parseCatalogue,
  type CatalogueInput,
  type ComponentCatalogue
} from './catalogue';
export {
  COLUMN_TYPES,
  ON_DELETE,
  changes,
  column,
  component,
  defaultValue,
  fromJSON,
  normalise,
  stableJson,
  toJSON,
  validate,
  type Change,
  type Column,
  type ColumnInput,
  type ColumnType,
  type Component,
  type OnDelete
} from './component';
export { StoreError } from './error';
export * from './format';
export { memoryBackend } from './memory';
export {
  forkWorld,
  restoreWorld,
  snapshotWorld,
  type CustomTableContext,
  type CustomTableMapping,
  type ForkWorldOptions,
  type HostCollectionTransform,
  type RestoreWorldOptions,
  type RestoreWorldResult,
  type SnapshotEdl,
  type SnapshotEdlAtom,
  type SnapshotEngine,
  type SnapshotHost,
  type SnapshotWorldOptions,
  type WorldSnapshot
} from './transfer';
export type {
  Data,
  Eid,
  HostKey,
  HostKeyType,
  HostScanOptions,
  Op
} from './backend';

/** Table name convention for a component (`c_<name>`) */
export const tableName = (c: Component | string) =>
  `c_${typeof c === 'string' ? c : c.name}`;

export type Store = {
  /** The World's storage backend */
  readonly backend: StoreBackend;
  /** The definitions the World holds, by name */
  components: Map<string, Component>;
  /** @internal Coordinates rollback of Store and in-process state. */
  readonly transactions: StoreTransactions;
};

export type OpenStoreOptions = {
  /** Optional Host-supplied UUID for a new World (must match if reopening) */
  worldId?: string;
};

/**
 * Opens the Store over a backend, with the components already defined in
 * the World. With no argument, opens a fresh private in-memory World.
 */
export const openStore = (
  backend?: StoreBackend,
  options: OpenStoreOptions = {}
): Store => {
  const b = backend === undefined ? memoryBackend(options) : backend;
  if (backend !== undefined && options.worldId !== undefined) {
    const supplied = normaliseWorldId(options.worldId);
    const actual = b.worldId();
    if (supplied !== actual) {
      throw new StoreError(
        'invalid_value',
        `World already has ID '${actual}', which differs from supplied '${supplied}'.`
      );
    }
  }
  const components = new Map(b.definitions().map(c => [c.name, c]));
  return {
    backend: b,
    components,
    transactions: new StoreTransactions(b, components)
  };
};

/** Detaches recorders and Query subscriptions before closing the World's backend */
export const closeStore = (store: Store) => {
  store.transactions.detachObservers();
  store.transactions.closed = true;
  store.backend.close();
};

/** The World's stable UUID */
export const worldId = (store: Store): string => store.backend.worldId();

// -- Transactions -------------------------------------------------------------

/** Begins a transaction (spec/store.md#transactions) */
export const begin = (store: Store) => store.transactions.begin();
export const commit = (store: Store) => store.transactions.commit();
export const rollback = (store: Store) => store.transactions.rollback();
/** Opens a savepoint, which starts a transaction if none is open */
export const savepoint = (store: Store, name: string) =>
  store.transactions.savepoint(name);
/** Ends a savepoint, keeping its work in whatever encloses it */
export const release = (store: Store, name: string) =>
  store.transactions.release(name);
/** Undoes everything since the savepoint opened, and ends it */
export const rollbackTo = (store: Store, name: string) =>
  store.transactions.rollback(name);
/** Releases the savepoint on success, rolls it back if the function throws. */
export const inSavepoint = <T>(store: Store, name: string, fn: () => T): T =>
  store.transactions.inSavepoint(name, fn);

// -- Components ---------------------------------------------------------------

/**
 * Defines a component. Defining one the store already has is fine if the
 * definition is the same. If it differs, compatible changes are made in
 * place, and any other throws an `incompatible_change` error (see
 * `changes`).
 */
export const define = (store: Store, c: Component): Component => {
  validate(c);
  // A definition another Store over the same backend stored is read back
  const previous =
    store.components.get(c.name) ?? store.backend.definition(c.name);
  if (previous && toJSON(previous) === toJSON(c)) {
    store.backend.define(previous, previous, []);
    store.components.set(c.name, previous);
    return previous;
  }
  const steps = previous ? changes(previous, c) : [];
  // A default that fills existing components must be a value of its column,
  // checked before any backend writes it
  for (const step of steps) {
    if (step.kind === 'add' || step.kind === 'fill') {
      defaultValue(c, step.col);
    }
  }
  store.backend.define(previous, c, steps);
  store.components.set(c.name, c);
  store.transactions.recordDefinition(c.name);
  return c;
};

/** The component definition called `name`, or undefined */
export const getComponent = (store: Store, name: string) =>
  store.components.get(name);

const fetchComponent = (store: Store, name: string) => {
  const c = store.components.get(name);
  if (!c) {
    throw new StoreError(
      'unknown_component',
      `No component '${name}' is defined.`
    );
  }
  return c;
};

// -- Entities -------------------------------------------------------------------

/** Makes an entity with no components */
export const createEntity = (store: Store): Eid => {
  const eid = store.backend.createEntity();
  store.transactions.recordCreation(eid);
  return eid;
};

/** @internal Current creation generation of `eid` on this open Store (0 if not recreated since open) */
export const entityGeneration = (store: Store, eid: Eid): number =>
  store.transactions.generation(eid);

/**
 * Raises the open Store's automatic Entity ID allocation counter to at least
 * `minId` without creating an Entity or recording a Change set entry. Never
 * lowers the counter and survives transaction and savepoint rollback.
 */
export const advanceEntityIdFloor = (store: Store, minId: Eid): void => {
  if (!Number.isSafeInteger(minId) || minId < 0) {
    throw new StoreError(
      'invalid_value',
      `Entity ID floor must be a non-negative safe integer, got ${String(minId)}.`
    );
  }
  store.backend.advanceEntityIdFloor(minId);
};

/** @internal Preserves an explicit ID on import, Restore or Fork and raises the allocation counter if needed */
export const ensureEntity = (store: Store, eid: Eid): void => {
  if (!Number.isSafeInteger(eid) || eid < 1) {
    throw new StoreError(
      'invalid_value',
      `Entity ID must be a positive safe integer, got ${String(eid)}.`
    );
  }
  if (!store.backend.exists(eid)) {
    store.backend.insertEntity(eid);
    store.transactions.recordExplicitCreation(eid);
  }
};

/** TypeScript-only fractional Frame loop clock (0 if unset) */
export const frameTime = (store: Store): number => store.backend.frameTime();

/** Sets the TypeScript-only fractional Frame loop clock */
export const setFrameTime = (store: Store, time: number): void =>
  store.backend.setFrameTime(time);

/** Whether the entity exists */
export const exists = (store: Store, eid: Eid) => store.backend.exists(eid);

/** Every entity in the World, in ascending id order */
export const entities = (store: Store): Eid[] => store.backend.entities();

/**
 * Deletes an entity and its components. Entities holding a `cascade`
 * Reference to it are deleted too, and `nullify` References to it are
 * emptied. A `restrict` Reference to it, the default, refuses the delete
 * with a `referenced` error and changes nothing.
 */
export const deleteEntity = (store: Store, eid: Eid) => {
  const recorded = store.transactions.prepareDeletion(
    eid,
    createDeletionClosure(store, eid)
  );
  try {
    store.backend.deleteEntity(eid);
  } catch (error) {
    if (error instanceof StoreError && error.code === 'referenced') {
      throw new StoreError(
        'referenced',
        `Entity ${eid} can't be deleted: ${referrers(store, eid)}.`
      );
    }
    throw error;
  }
  recorded?.();
  store.transactions.recordDeletion();
};

/** What holds a `restrict` Reference to an entity, for an error message */
const referrers = (store: Store, eid: Eid) => {
  const out: string[] = [];
  for (const [name, c] of store.components) {
    for (const col of c.columns) {
      if (col.type === 'eid' && col.onDelete === 'restrict') {
        const holders = query(store, { where: [[name, col.name, eid]] });
        if (holders.length > 0) {
          out.push(`${name}.${col.name} of ${holders.join(', ')} refers to it`);
        }
      }
    }
  }
  return out.join('; ');
};

/**
 * Gives an entity a component, replacing it whole if it has it already.
 * Properties missing from `data` take their defaults.
 */
export const put = (store: Store, eid: Eid, name: string, data: Data) => {
  const c = fetchComponent(store, name);
  writeRows(store, c, [[eid, normalise(c, data)]]);
};

const writeRows = (
  store: Store,
  c: Component,
  rows: readonly (readonly [Eid, unknown[]])[]
) => {
  const recorded = store.transactions.prepareWrite(c, rows);
  store.backend.write(c, rows);
  recorded?.();
};

/**
 * Gives each entity in `rows` the component `name`, as `put` does. All or
 * nothing: if one row fails, none is written, and the error names that row
 * as `put`'s would.
 */
export const putMany = (
  store: Store,
  name: string,
  rows: readonly (readonly [Eid, Data])[]
) => {
  const c = fetchComponent(store, name);
  if (rows.length === 0) {
    return;
  }
  writeRows(
    store,
    c,
    rows.map(([eid, data]) => [eid, normalise(c, data)] as const)
  );
};

/** Takes a component from an entity */
export const remove = (store: Store, eid: Eid, name: string) => {
  const c = fetchComponent(store, name);
  const recorded = store.transactions.prepareRemoval(eid, name);
  store.backend.remove(c, eid);
  recorded?.();
};

/** An entity's component, or undefined if it has none by that name */
export const get = (store: Store, eid: Eid, name: string): Data | undefined =>
  select(store, [name], { eids: [eid] })[0]?.[1][name];

/** Every component an entity has, by name */
export const components = (store: Store, eid: Eid): Record<string, Data> =>
  select(store, [...store.components.keys()], { eids: [eid] })[0]?.[1] ?? {};

// -- Change sets ------------------------------------------------------------------

/**
 * The components added, changed or removed since the change set was last
 * taken, in entity then component order, and starts a new one. Taking it
 * after a transaction commits gives that transaction's change set; see
 * `OdgnEcs.take_changes/1` and spec/store.md#change-sets.
 *
 * Only the net change shows: a component added then removed is not there,
 * and one put again with the same values is not changed. Changes rolled
 * back are not there either. Removes made by deleting an entity, or by a
 * `cascade` Reference, are. The change set belongs to the open World, not
 * its saved state, so it starts empty when the store opens.
 */
export const takeChanges = (store: Store): ChangeSetEntry[] => {
  const out: ChangeSetEntry[] = [];
  for (const note of store.transactions.takeChangeNotes()) {
    const entry = changeEntry(store, note, get);
    if (entry) {
      out.push(entry);
    }
  }
  return out;
};

/** Starts a new change set without reading the one so far */
export const discardChanges = (store: Store) => {
  store.transactions.takeChangeNotes();
};

// -- Queries ----------------------------------------------------------------------

export const OPS = ['==', '!=', '<', '<=', '>', '>=', 'in'] as const;

/**
 * `[component, property, value]` tests equality, and a null value matches a
 * missing one. `[component, property, op, value]` takes an `op` from `OPS`
 * (`in` with a list).
 */
export type Condition =
  readonly [string, string, unknown] | readonly [string, string, Op, unknown];

export type Order =
  readonly [string, string] | readonly [string, string, 'asc' | 'desc'];

export type QueryOptions = {
  /** Only these entities */
  eids?: readonly Eid[];
  /** At most this many */
  limit?: number;
  /** Skip this many (TypeScript only) */
  offset?: number;
  /** Entity id breaks ties */
  orderBy?: readonly Order[];
  /** Conditions that all hold; each implies its component */
  where?: readonly Condition[];
  /** Components every result has */
  with?: readonly string[];
  /** Components no result has (TypeScript only) */
  without?: readonly string[];
};

const fetchColumn = (store: Store, name: string, prop: string) => {
  const col = store.components.get(name)?.columns.find(c => c.name === prop);
  if (!col) {
    throw new TypeError(`Component '${name}' has no property '${prop}'.`);
  }
  return col;
};

/**
 * A condition's value for a `json` or `array` property as it would read
 * back once stored, so backends compare like with like
 */
const asJson = (value: unknown): unknown => {
  if (typeof value === 'number') {
    return value;
  }
  // Undefined for a value JSON has no form for, such as a function
  const text = JSON.stringify(value) as string | undefined;
  return text === undefined ? value : (JSON.parse(text) as unknown);
};

const normaliseCondition = (store: Store, c: Condition): StoreCondition => {
  const [name, prop, op, value] =
    c.length === 3
      ? [c[0], c[1], '==' as Op, c[2]]
      : c.length === 4 && OPS.includes(c[2])
        ? [c[0], c[1], c[2], c[3]]
        : (() => {
            throw new TypeError(
              `Unknown query condition: ${JSON.stringify(c)}`
            );
          })();
  if (op === 'in' && !Array.isArray(value)) {
    throw new TypeError(`Bad value for in: ${JSON.stringify(value)}`);
  }
  const column = fetchColumn(store, name, prop);
  const isJson = column.type === 'json' || column.type === 'array';
  return {
    column,
    name,
    op,
    prop,
    value: !isJson
      ? value
      : op === 'in'
        ? (value as unknown[]).map(asJson)
        : asJson(value)
  };
};

const normaliseOrder = (store: Store, o: Order): StoreOrder => {
  const dir = o[2] ?? 'asc';
  if (dir !== 'asc' && dir !== 'desc') {
    throw new TypeError(`Unknown query order: ${JSON.stringify(o)}`);
  }
  fetchColumn(store, o[0], o[1]);
  return { dir, name: o[0], prop: o[1] };
};

/**
 * The query as the backend takes it, or undefined when a component it
 * requires isn't defined, so nothing can match. A malformed one throws a
 * `TypeError`, the caller's mistake rather than a Store error.
 */
export const normaliseQuery = (
  store: Store,
  opts: QueryOptions
): StoreQuery | undefined => {
  // A malformed condition is the caller's mistake whether or not its
  // component is defined
  for (const c of opts.where ?? []) {
    if (!(c.length === 3 || (c.length === 4 && OPS.includes(c[2])))) {
      throw new TypeError(`Unknown query condition: ${JSON.stringify(c)}`);
    }
  }
  const named = [...(opts.with ?? []), ...(opts.where ?? []).map(w => w[0])];
  if (named.some(name => !store.components.has(name))) {
    return undefined;
  }
  if (
    opts.limit !== undefined &&
    (!Number.isInteger(opts.limit) || opts.limit < 0)
  ) {
    throw new TypeError(`Bad query limit: ${JSON.stringify(opts.limit)}`);
  }
  return {
    ...(opts.eids ? { eids: opts.eids } : {}),
    ...(opts.limit !== undefined ? { limit: opts.limit } : {}),
    ...(opts.offset !== undefined ? { offset: opts.offset } : {}),
    orderBy: (opts.orderBy ?? []).map(o => normaliseOrder(store, o)),
    where: (opts.where ?? []).map(c => normaliseCondition(store, c)),
    with: [...new Set(named)],
    without: (opts.without ?? []).filter(name => store.components.has(name))
  };
};

/**
 * The entities that match every option, in id order unless `orderBy` says
 * otherwise. With no options, every entity.
 */
export const query = (store: Store, opts: QueryOptions = {}): Eid[] => {
  const q = normaliseQuery(store, opts);
  return q ? store.backend.select(q, []).map(([eid]) => eid) : [];
};

/**
 * The entities `query` finds for `opts`, each with its data for the
 * components in `names` that it has.
 */
export const select = (
  store: Store,
  names: readonly string[],
  opts: QueryOptions = {}
): [Eid, Record<string, Data>][] => {
  const q = normaliseQuery(store, opts);
  if (!q) {
    return [];
  }
  const selected = [...new Set(names)]
    .map(n => store.components.get(n))
    .filter((c): c is Component => c !== undefined);
  return store.backend.select(q, selected);
};

// -- Host collections ---------------------------------------------------------

const COLLECTION_NAME = /^[a-z][\d_a-z]*$/;

const checkHostKey = (
  collection: string,
  keyType: HostKeyType,
  key: unknown
): HostKey => {
  if (keyType === 'string') {
    if (typeof key !== 'string' || !key.isWellFormed()) {
      throw new StoreError(
        'invalid_value',
        `Collection '${collection}' expects a valid UTF-8 string key.`
      );
    }
    return key;
  }
  if (typeof key !== 'number' || !Number.isSafeInteger(key)) {
    throw new StoreError(
      'invalid_value',
      `Collection '${collection}' expects a safe integer key in ±(2^53 - 1).`
    );
  }
  return key === 0 ? 0 : key;
};

const requireCollection = (store: Store, name: string): HostKeyType => {
  const keyType = store.backend.host.collections().get(name);
  if (!keyType) {
    throw new StoreError(
      'unknown_collection',
      `Host collection '${name}' is not defined.`
    );
  }
  return keyType;
};

/**
 * Declares a transactional Host collection with one key type (`'string'` or
 * `'int'`). Redeclaring with the same key type is a no-op; redeclaring with
 * a different key type throws `incompatible_change`.
 */
export const defineCollection = (
  store: Store,
  name: string,
  keyType: HostKeyType
): void => {
  if (typeof name !== 'string' || !COLLECTION_NAME.test(name)) {
    throw new StoreError(
      'invalid_value',
      `Collection name '${String(name)}' is not an identifier.`
    );
  }
  if (keyType !== 'string' && keyType !== 'int') {
    throw new StoreError(
      'invalid_value',
      `Collection '${name}' has unknown key type '${String(keyType)}'.`
    );
  }
  const existing = store.backend.host.collections().get(name);
  if (existing !== undefined) {
    if (existing !== keyType) {
      throw new StoreError(
        'incompatible_change',
        `Collection '${name}' is already declared with key type '${existing}', not '${keyType}'.`
      );
    }
    return;
  }
  store.backend.host.define(name, keyType);
};

/** Declared Host collections and their key types */
export const hostCollections = (store: Store): Map<string, HostKeyType> =>
  store.backend.host.collections();

/**
 * Reads `key` from Host collection `name`. Returns `undefined` when missing,
 * and `null` when JSON `null` was stored.
 */
export const hostGet = (store: Store, name: string, key: HostKey): unknown => {
  const keyType = requireCollection(store, name);
  const validKey = checkHostKey(name, keyType, key);
  const res = store.backend.host.get(name, keyType, validKey);
  return res.found ? res.value : undefined;
};

/** Stores JSON-compatible `value` under `key` in Host collection `name` */
export const hostPut = (
  store: Store,
  name: string,
  key: HostKey,
  value: unknown
): void => {
  const keyType = requireCollection(store, name);
  const validKey = checkHostKey(name, keyType, key);
  checkJsonValue(value);
  store.backend.host.put(name, keyType, validKey, value);
};

/** Removes `key` from Host collection `name`, if present */
export const hostDelete = (store: Store, name: string, key: HostKey): void => {
  const keyType = requireCollection(store, name);
  const validKey = checkHostKey(name, keyType, key);
  store.backend.host.delete(name, keyType, validKey);
};

/** Scans entries in Host collection `name` in key order */
export const hostScan = (
  store: Store,
  name: string,
  options: HostScanOptions = {}
): [HostKey, unknown][] => {
  const keyType = requireCollection(store, name);
  if (options.from !== undefined) {
    checkHostKey(name, keyType, options.from);
  }
  if (options.to !== undefined) {
    checkHostKey(name, keyType, options.to);
  }
  if (
    options.limit !== undefined &&
    (!Number.isInteger(options.limit) || options.limit < 0)
  ) {
    throw new StoreError(
      'invalid_value',
      'Scan limit must be a non-negative integer.'
    );
  }
  if (
    options.order !== undefined &&
    options.order !== 'asc' &&
    options.order !== 'desc'
  ) {
    throw new StoreError(
      'invalid_value',
      "Scan order must be 'asc' or 'desc'."
    );
  }
  return store.backend.host.scan(name, keyType, options);
};

/** Number of entries in Host collection `name` */
export const hostCount = (store: Store, name: string): number => {
  const keyType = requireCollection(store, name);
  return store.backend.host.count(name, keyType);
};

export { elements, type ElementsOptions } from './elements';
export type { EntityIdentity } from './identity';
export {
  subscribeQuery,
  type QueryDelta,
  type QueryDeltaEntered,
  type QueryDeltaMoved,
  type QueryDeltaUpdated,
  type QueryPullResult,
  type QueryResyncReason,
  type QueryResyncResult,
  type QuerySubscribeResult,
  type QuerySubscription,
  type QuerySubscriptionItem,
  type QuerySubscriptionOptions,
  type QuerySubscriptionStatus
} from './subscriptions';
export {
  armSystems,
  dueSystems,
  nextDue,
  runSystem,
  type System
} from './system';
