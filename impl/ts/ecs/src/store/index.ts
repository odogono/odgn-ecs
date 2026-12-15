/**
 * The Store: the operations a Host uses to query and change a World
 * (spec/store.md), at parity with `odgn_ecs` (ADR 0019).
 *
 * The functions here check every operation, then hand it to the World's
 * storage backend (`./backend.ts`, ADR 0005). The SQLite backend
 * (`./sqlite`) holds a World in the layout `spec/storage.md` gives, which
 * `odgn_ecs` also reads and writes.
 *
 * `World` keeps pending changes and proxies on top of these functions, and
 * writes through them on flush.
 */
import type { Database } from '../db';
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
import { memoryBackend } from './memory';
import { isSqlite, sqliteBackend, type RawSql } from './sqlite';

export * from './component';
export { StoreError } from './error';
export * from './format';
export { memoryBackend } from './memory';
export * from './sqlite/sql';
export { SCHEMA, type RawSql } from './sqlite';
export type {
  Data,
  Eid,
  HostKey,
  HostKeyType,
  HostScanOptions,
  Op
} from './backend';

/** @internal Transaction lifecycle hooks for layers above the Store (e.g. World) */
export type StoreTxListener = {
  onBegin?: () => void;
  onCommit?: () => void;
  onRelease?: (name: string) => void;
  onRollback?: () => void;
  onRollbackTo?: (name: string) => void;
  onSavepoint?: (name: string) => void;
};

type GenFrame = {
  kind: 'savepoint' | 'tx';
  name?: string;
  saved: Map<Eid, number>;
};

export type Store = {
  /** The World's storage backend */
  readonly backend: StoreBackend;
  /** The definitions the World holds, by name */
  components: Map<string, Component>;
  /**
   * The SQLite connection, for SQL of a caller's own. It throws on a World
   * whose backend isn't SQLite. It moves to the optional SQLite package in
   * #27.
   */
  readonly db: Database;
  /** @internal Transaction-aware entity creation tokens for ID reuse detection */
  readonly generations: Map<Eid, number>;
  /** @internal Rollback stack for `generations` */
  readonly genStack: GenFrame[];
  /** @internal Monotonic token source (never rolled back) */
  nextGeneration: number;
  /** @internal Transaction lifecycle subscribers */
  readonly txListeners: Set<StoreTxListener>;
};

export type OpenStoreOptions = {
  /** Optional Host-supplied UUID for a new World (must match if reopening) */
  worldId?: string;
};

/**
 * Opens the Store over a backend, with the components already defined in
 * the World. With no argument, opens a fresh private in-memory World. Given
 * a SQLite database, opens the SQLite backend over it.
 */
export const openStore = (
  backend?: Database | StoreBackend,
  options: OpenStoreOptions = {}
): Store => {
  const b =
    backend === undefined
      ? memoryBackend(options)
      : 'write' in backend
        ? backend
        : sqliteBackend(backend, options);
  if (
    backend !== undefined &&
    'write' in backend &&
    options.worldId !== undefined
  ) {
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
    get db(): Database {
      if (!isSqlite(b)) {
        throw new TypeError(
          `The World's backend is ${b.name}, not SQLite, so it has no SQL connection.`
        );
      }
      return b.db;
    },
    generations: new Map(),
    genStack: [],
    nextGeneration: 1,
    txListeners: new Set()
  };
};

/** @internal Subscribes to transaction lifecycle events on `store` */
export const onStoreTransaction = (
  store: Store,
  listener: StoreTxListener
): (() => void) => {
  store.txListeners.add(listener);
  return () => {
    store.txListeners.delete(listener);
  };
};

/** Closes the World's backend */
export const closeStore = (store: Store) => store.backend.close();

/** The World's stable UUID */
export const worldId = (store: Store): string => store.backend.worldId();

// -- Transactions -------------------------------------------------------------

const refreshDefinitions = (store: Store) => {
  store.components.clear();
  for (const c of store.backend.definitions()) {
    store.components.set(c.name, c);
  }
};

const bumpGeneration = (store: Store, eid: Eid) => {
  const prev = store.generations.get(eid) ?? 0;
  const top = store.genStack.at(-1);
  if (top && !top.saved.has(eid)) {
    top.saved.set(eid, prev);
  }
  // Draw from a monotonic counter that survives rollback so a rolled-back
  // creation's token is never handed out to a later entity reusing `eid`.
  store.generations.set(eid, store.nextGeneration++);
};

const restoreGenerations = (store: Store, frames: GenFrame[]) => {
  for (let i = frames.length - 1; i >= 0; i--) {
    for (const [eid, prev] of frames[i]!.saved) {
      if (prev === 0) {
        store.generations.delete(eid);
      } else {
        store.generations.set(eid, prev);
      }
    }
  }
};

/** Begins a transaction (spec/store.md#transactions) */
export const begin = (store: Store) => {
  store.backend.begin();
  store.genStack.push({ kind: 'tx', saved: new Map() });
  for (const l of store.txListeners) {
    l.onBegin?.();
  }
};
export const commit = (store: Store) => {
  store.backend.commit();
  let popped = false;
  for (let i = store.genStack.length - 1; i >= 0; i--) {
    if (store.genStack[i]!.kind === 'tx') {
      store.genStack.length = i;
      popped = true;
      break;
    }
  }
  if (!popped) {
    store.genStack.length = 0;
  }
  for (const l of store.txListeners) {
    l.onCommit?.();
  }
};
export const rollback = (store: Store) => {
  store.backend.rollback();
  let restored = false;
  for (let i = store.genStack.length - 1; i >= 0; i--) {
    if (store.genStack[i]!.kind === 'tx') {
      restoreGenerations(store, store.genStack.splice(i));
      restored = true;
      break;
    }
  }
  if (!restored && store.genStack.length > 0) {
    restoreGenerations(store, store.genStack.splice(0));
  }
  refreshDefinitions(store);
  for (const l of store.txListeners) {
    l.onRollback?.();
  }
};
/** Opens a savepoint, which starts a transaction if none is open */
export const savepoint = (store: Store, name: string) => {
  store.backend.savepoint(name);
  store.genStack.push({ kind: 'savepoint', name, saved: new Map() });
  for (const l of store.txListeners) {
    l.onSavepoint?.(name);
  }
};
/** Ends a savepoint, keeping its work in whatever encloses it */
export const release = (store: Store, name: string) => {
  store.backend.release(name);
  for (let i = store.genStack.length - 1; i >= 0; i--) {
    const f = store.genStack[i]!;
    if (f.kind === 'savepoint' && f.name === name) {
      const popped = store.genStack.splice(i);
      const enclosing = store.genStack.at(-1);
      if (enclosing) {
        for (const frame of popped) {
          for (const [eid, prev] of frame.saved) {
            if (!enclosing.saved.has(eid)) {
              enclosing.saved.set(eid, prev);
            }
          }
        }
      }
      break;
    }
  }
  for (const l of store.txListeners) {
    l.onRelease?.(name);
  }
};
/** Undoes everything since the savepoint opened, and ends it */
export const rollbackTo = (store: Store, name: string) => {
  store.backend.rollbackTo(name);
  for (let i = store.genStack.length - 1; i >= 0; i--) {
    const f = store.genStack[i]!;
    if (f.kind === 'savepoint' && f.name === name) {
      restoreGenerations(store, store.genStack.splice(i));
      break;
    }
  }
  refreshDefinitions(store);
  for (const l of store.txListeners) {
    l.onRollbackTo?.(name);
  }
};

/**
 * Runs `fn` inside a savepoint: released if it returns, rolled back if it
 * throws, with the Store's definitions as they were.
 */
export const inSavepoint = <T>(store: Store, name: string, fn: () => T): T => {
  savepoint(store, name);
  try {
    const result = fn();
    release(store, name);
    return result;
  } catch (error) {
    rollbackTo(store, name);
    throw error;
  }
};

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
  bumpGeneration(store, eid);
  return eid;
};

/** @internal Current creation generation of `eid` on this open Store (0 if not recreated since open) */
export const entityGeneration = (store: Store, eid: Eid): number =>
  store.generations.get(eid) ?? 0;

/** @internal Ensures entity `eid` exists (for JSON import preserving IDs) */
export const ensureEntity = (store: Store, eid: Eid): void => {
  if (!Number.isSafeInteger(eid) || eid < 1) {
    throw new StoreError(
      'invalid_value',
      `Entity ID must be a positive safe integer, got ${String(eid)}.`
    );
  }
  const existed = store.backend.exists(eid);
  store.backend.ensureEntity(eid);
  if (!existed) {
    bumpGeneration(store, eid);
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
  store.backend.write(c, [[eid, normalise(c, data)]]);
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
  store.backend.write(
    c,
    rows.map(([eid, data]) => [eid, normalise(c, data)] as const)
  );
};

/** Takes a component from an entity */
export const remove = (store: Store, eid: Eid, name: string) => {
  store.backend.remove(fetchComponent(store, name), eid);
};

/** An entity's component, or undefined if it has none by that name */
export const get = (store: Store, eid: Eid, name: string): Data | undefined =>
  select(store, [name], { eids: [eid] })[0]?.[1][name];

/** Every component an entity has, by name */
export const components = (store: Store, eid: Eid): Record<string, Data> =>
  select(store, [...store.components.keys()], { eids: [eid] })[0]?.[1] ?? {};

// -- Change sets ------------------------------------------------------------------

/**
 * A component that changed: `added` and `changed` carry its data now,
 * `removed` carries null.
 */
export type ChangeSetEntry = [
  eid: Eid,
  name: string,
  kind: 'added' | 'changed' | 'removed',
  data: Data | null
];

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
  for (const { eid, existed, name } of store.backend.takeChanges()) {
    const data = store.components.has(name) ? get(store, eid, name) : undefined;
    if (data) {
      out.push([eid, name, existed ? 'changed' : 'added', data]);
    } else if (existed) {
      out.push([eid, name, 'removed', null]);
    }
  }
  return out;
};

/** Starts a new change set without reading the one so far */
export const discardChanges = (store: Store) => {
  store.backend.takeChanges();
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
  /**
   * A raw SQL condition (TypeScript, SQLite only). Each component is joined
   * under its own name, so it can say `stats.hp > ?`.
   */
  sql?: RawSql;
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
  return { column: fetchColumn(store, name, prop), name, op, prop, value };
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
const normaliseQuery = (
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

const run = (
  store: Store,
  q: StoreQuery,
  selected: readonly Component[],
  sql: RawSql | undefined
) => {
  if (!sql) {
    return store.backend.select(q, selected);
  }
  if (!isSqlite(store.backend)) {
    throw new TypeError(
      `A raw SQL query needs the SQLite backend, not ${store.backend.name}.`
    );
  }
  return store.backend.selectSql(q, selected, sql);
};

/**
 * The entities that match every option, in id order unless `orderBy` says
 * otherwise. With no options, every entity.
 */
export const query = (store: Store, opts: QueryOptions = {}): Eid[] => {
  const q = normaliseQuery(store, opts);
  return q ? run(store, q, [], opts.sql).map(([eid]) => eid) : [];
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
  return run(store, q, selected, opts.sql);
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

export const checkJsonValue = (
  value: unknown,
  seen = new Set<unknown>()
): void => {
  if (value === null || typeof value === 'boolean') {
    return;
  }
  if (typeof value === 'string') {
    if (!value.isWellFormed()) {
      throw new StoreError(
        'invalid_value',
        'Host collection string values must be valid UTF-8.'
      );
    }
    return;
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new StoreError(
        'invalid_value',
        'Host collection values must be JSON-compatible (finite numbers only).'
      );
    }
    return;
  }
  if (typeof value !== 'object') {
    throw new StoreError(
      'invalid_value',
      `Host collection values must be JSON-compatible (got ${typeof value}).`
    );
  }
  if (seen.has(value)) {
    throw new StoreError(
      'invalid_value',
      'Host collection values must not contain circular references.'
    );
  }
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      for (const item of value) {
        checkJsonValue(item, seen);
      }
      return;
    }
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) {
      throw new StoreError(
        'invalid_value',
        'Host collection values must be plain JSON objects.'
      );
    }
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (!k.isWellFormed()) {
        throw new StoreError(
          'invalid_value',
          'Host collection object keys must be valid UTF-8.'
        );
      }
      checkJsonValue(v, seen);
    }
  } finally {
    seen.delete(value);
  }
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
export {
  armSystems,
  dueSystems,
  nextDue,
  runSystem,
  type System
} from './system';
