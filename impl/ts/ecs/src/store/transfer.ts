/**
 * Lossless World transfer, Restore and isolated Fork (ADR 0004).
 *
 * Moves a World between backends by capturing a consistent committed boundary
 * (`snapshotWorld`) and loading it atomically into an empty destination via
 * `restoreWorld` or `forkWorld`.
 */
import type {
  Data,
  Eid,
  HostKey,
  HostKeyType,
  StoreBackend,
  StoredReceipt,
  StoredTimer,
  StoredWaiting
} from './backend';
import type { Component } from './component';
import { StoreError } from './error';
import { generateWorldId, normaliseWorldId } from './format';
import {
  commit,
  define,
  defineCollection,
  ensureEntity,
  hostPut,
  openStore,
  putMany,
  release,
  rollback,
  savepoint,
  setFrameTime,
  takeChanges,
  type Store
} from './index';
import { checkJsonValue } from './json';
import { memoryBackend } from './memory';
import { MAX_TIMER_AT, MAX_WORLD_TIME, MIN_TIMER_AT } from './time';

export type SnapshotEdlAtom = {
  bases: string[];
  name: string;
  src?: string;
};

export type SnapshotEdl = {
  atoms: SnapshotEdlAtom[];
  deletedNames: [string, Eid][];
  entityLineage: [Eid, string[]][];
  entityScripts: [Eid, string][];
  hash: string | null;
  values: [Eid, Record<string, Data>][];
};

export type SnapshotEngine = {
  receipts: StoredReceipt[];
  timers: StoredTimer[];
  waiting: StoredWaiting[];
  worldTime: number;
};

export type SnapshotHost = {
  collections: Record<string, HostKeyType>;
  items: Record<string, [HostKey, unknown][]>;
};

export type WorldSnapshot = {
  components: Component[];
  data: Record<string, [Eid, Data][]>;
  edl: SnapshotEdl;
  engine: SnapshotEngine;
  entities: Eid[];
  format: 2;
  frameTime: number;
  host: SnapshotHost;
  /** Custom tables explicitly opted out with `'ignore'` during snapshot */
  ignoredCustomTables: string[];
  systems: [string, number][];
  worldId: string;
};

export type CustomTableContext = {
  defineCollection: (name: string, keyType: HostKeyType) => void;
  put: (collection: string, key: HostKey, value: unknown) => void;
};

export type CustomTableMapping =
  | 'ignore'
  | {
      collection: string;
      key: (row: Record<string, unknown>) => HostKey;
      keyType: HostKeyType;
      value?: (row: Record<string, unknown>) => unknown;
    }
  | ((rows: Record<string, unknown>[], ctx: CustomTableContext) => void);

export type SnapshotWorldOptions = {
  /**
   * Explicit mappings for custom SQLite tables outside the standard format 2
   * schema. Any custom table without an entry causes `snapshotWorld` to fail
   * with `lossy_transfer` without modifying the source.
   */
  customTables?: Record<string, CustomTableMapping>;
};

export type RestoreWorldOptions = {
  /** Fresh positive integer Writer generation established by the Host before resuming */
  writerGeneration: number;
};

export type RestoreWorldResult = {
  /** Custom tables that were explicitly ignored when capturing the snapshot */
  ignoredCustomTables: string[];
  store: Store;
  writerGeneration: number;
};

export type HostCollectionTransform =
  'clear' | 'drop' | ((items: [HostKey, unknown][]) => [HostKey, unknown][]);

export type ForkWorldOptions = {
  /**
   * Optional transformations on copied Host collections (for example,
   * `{ outbox: 'clear' }` or a function transforming the copied host state).
   */
  transformHostCollections?:
    | Record<string, HostCollectionTransform>
    | ((host: SnapshotHost) => SnapshotHost);
};

const deepClone = <T>(value: T): T => structuredClone(value);

const isStore = (target: Store | StoreBackend): target is Store =>
  'backend' in target && 'components' in target;

const resolveDestination = (target?: Store | StoreBackend): Store => {
  if (!target) {
    return openStore(memoryBackend());
  }
  return isStore(target) ? target : openStore(target);
};

const assertIdle = (store: Store) => {
  if (store.backend.inTransaction()) {
    throw new StoreError(
      'uncommitted_transaction',
      'Cannot transfer into a destination with an open transaction.'
    );
  }
};

const assertNoState = (store: Store) => {
  if (Object.values(store.backend.presentState()).some(Boolean)) {
    throw new StoreError(
      'lossy_transfer',
      'Destination World must be empty before Restore or Fork.'
    );
  }
};

const assertEmptyDestination = (store: Store) => {
  assertIdle(store);
  assertNoState(store);
};

const cloneHost = (host: SnapshotHost): SnapshotHost => ({
  collections: { ...host.collections },
  items: Object.fromEntries(
    Object.entries(host.items).map(([name, entries]) => [
      name,
      entries.map(([k, v]) => [k, deepClone(v)] as [HostKey, unknown])
    ])
  )
});

const applyHostTransform = (
  host: SnapshotHost,
  transform: ForkWorldOptions['transformHostCollections']
): SnapshotHost => {
  const copy = cloneHost(host);
  if (!transform) {
    return copy;
  }
  if (typeof transform === 'function') {
    return transform(copy);
  }
  for (const [name, action] of Object.entries(transform)) {
    if (!(name in copy.collections)) {
      continue;
    }
    if (action === 'drop') {
      delete copy.collections[name];
      delete copy.items[name];
    } else if (action === 'clear') {
      copy.items[name] = [];
    } else {
      copy.items[name] = action(copy.items[name] ?? []);
    }
  }
  return copy;
};

/**
 * Captures a consistent committed boundary of a World as a backend-neutral
 * `WorldSnapshot`. Never mutates the source (including Change sets and Waiting
 * inputs). Refuses open transactions and unmapped custom SQL tables.
 */
export const snapshotWorld = (
  store: Store,
  options: SnapshotWorldOptions = {}
): WorldSnapshot => {
  const b = store.backend;
  if (b.inTransaction()) {
    throw new StoreError(
      'uncommitted_transaction',
      'Cannot snapshot a World while a transaction or savepoint is open.'
    );
  }

  savepoint(store, 'ecs_snapshot');
  try {
    return captureSnapshot(store, options);
  } finally {
    release(store, 'ecs_snapshot');
  }
};

const captureSnapshot = (
  store: Store,
  options: SnapshotWorldOptions
): WorldSnapshot => {
  const b = store.backend;
  const { host, ignoredCustomTables } = captureHost(b, options);
  const entities = b.entities();
  return {
    ...captureComponents(b),
    edl: captureEdl(b, entities),
    engine: captureEngine(b),
    entities,
    format: 2,
    frameTime: b.frameTime(),
    host,
    ignoredCustomTables,
    systems: [...b.systemRuns().entries()].sort(([a], [b]) =>
      a < b ? -1 : a > b ? 1 : 0
    ),
    worldId: b.worldId()
  };
};

// Defines an enumerable own entry, so a name such as `__proto__` is stored as
// data rather than reaching the prototype.
const setOwn = <T>(record: Record<string, T>, name: string, value: T) => {
  Object.defineProperty(record, name, {
    configurable: true,
    enumerable: true,
    value,
    writable: true
  });
};

const captureHost = (b: StoreBackend, options: SnapshotWorldOptions) => {
  const hostCollectionsMap = b.host.collections();
  const host: SnapshotHost = {
    collections: Object.fromEntries(hostCollectionsMap),
    items: Object.fromEntries(
      [...hostCollectionsMap.entries()].map(([name, keyType]) => [
        name,
        b.host
          .scan(name, keyType)
          .map(([k, v]) => [k, deepClone(v)] as [HostKey, unknown])
      ])
    )
  };
  const ignoredCustomTables: string[] = [];

  // Validate and apply explicit mappings for any custom SQL tables
  if (b.customTables) {
    const customNames = b.customTables.list();
    // Only entries the Host supplied count: inherited names such as
    // `constructor` are not mappings.
    const mappings = options.customTables ?? {};
    const unmapped = customNames.filter(name => !Object.hasOwn(mappings, name));
    if (unmapped.length > 0) {
      throw new StoreError(
        'lossy_transfer',
        `Unmapped custom SQL table(s) cannot be transferred losslessly: ${unmapped.join(', ')}. Supply explicit mappings in customTables.`
      );
    }

    const ctx: CustomTableContext = {
      defineCollection: (name, keyType) => {
        if (
          Object.hasOwn(host.collections, name) &&
          host.collections[name] !== keyType
        ) {
          throw new StoreError(
            'invalid_value',
            `Host collection '${name}' already has key type '${host.collections[name]}', cannot redeclare as '${keyType}'.`
          );
        }
        setOwn(host.collections, name, keyType);
        if (!Object.hasOwn(host.items, name)) {
          setOwn(host.items, name, []);
        }
      },
      put: (collection, key, value) => {
        if (!Object.hasOwn(host.collections, collection)) {
          throw new StoreError(
            'unknown_collection',
            `Host collection '${collection}' is not declared.`
          );
        }
        const entries = host.items[collection]!;
        if (entries.some(([k]) => k === key)) {
          throw new StoreError(
            'lossy_transfer',
            `Custom SQL table mapping overwrites existing key '${String(key)}' in Host collection '${collection}'.`
          );
        }
        entries.push([key, deepClone(value)]);
      }
    };

    for (const table of customNames) {
      const mapping = mappings[table]!;
      if (mapping === 'ignore') {
        ignoredCustomTables.push(table);
        continue;
      }
      const rows = b.customTables.read(table);
      if (typeof mapping === 'function') {
        mapping(rows, ctx);
      } else {
        ctx.defineCollection(mapping.collection, mapping.keyType);
        for (const row of rows) {
          const key = mapping.key(row);
          const value = mapping.value ? mapping.value(row) : row;
          ctx.put(mapping.collection, key, value);
        }
      }
    }
  }

  return { host, ignoredCustomTables };
};

const loadHost = (store: Store, host: SnapshotHost) => {
  for (const [name, keyType] of Object.entries(host.collections)) {
    defineCollection(store, name, keyType);
    for (const [key, value] of host.items[name] ?? []) {
      hostPut(store, name, key, value);
    }
  }
};

const captureComponents = (b: StoreBackend) => {
  const components = b.definitions().map(c => deepClone(c));
  const data: Record<string, [Eid, Data][]> = {};
  for (const comp of components) {
    const rows = b.select(
      { orderBy: [], where: [], with: [comp.name], without: [] },
      [comp]
    );
    data[comp.name] = rows.map(([eid, comps]) => [
      eid,
      deepClone(comps[comp.name]!)
    ]);
  }

  return { components, data };
};

const loadComponents = (store: Store, snapshot: WorldSnapshot) => {
  for (const comp of snapshot.components) {
    define(store, deepClone(comp));
  }
  for (const comp of snapshot.components) {
    const rows = snapshot.data[comp.name];
    if (rows && rows.length > 0) {
      putMany(store, comp.name, rows);
    }
  }
};

const captureEdl = (b: StoreBackend, entities: Eid[]): SnapshotEdl => {
  // EDL history
  const scriptOwners = b.edl.scriptOwners();
  const atomScriptByName = new Map<string, string>();
  const entityScripts: [Eid, string][] = [];
  for (const owner of scriptOwners) {
    if (owner.kind === 'atom') {
      atomScriptByName.set(owner.name, owner.src);
    } else {
      entityScripts.push([owner.eid, owner.src]);
    }
  }
  const atoms: SnapshotEdlAtom[] = b.edl.atomNames().map(name => {
    const bases = b.edl.atomLineage(name) ?? [];
    const src = atomScriptByName.get(name);
    return src === undefined ? { bases, name } : { bases, name, src };
  });
  const entityLineage: [Eid, string[]][] = [];
  const values: [Eid, Record<string, Data>][] = [];
  for (const eid of entities) {
    const lineage = b.edl.entityLineage(eid);
    if (lineage.length > 0) {
      entityLineage.push([eid, [...lineage]]);
    }
    const saved = b.edl.values(eid);
    if (Object.keys(saved).length > 0) {
      values.push([eid, deepClone(saved)]);
    }
  }
  const deletedNames = [...b.edl.deletedNames().entries()].sort(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0
  );

  return {
    atoms,
    deletedNames,
    entityLineage,
    entityScripts,
    hash: b.edl.hash() ?? null,
    values
  };
};

const loadEdl = (b: StoreBackend, edl: SnapshotEdl) => {
  const hasEdl =
    edl.hash !== null ||
    edl.atoms.length > 0 ||
    edl.entityLineage.length > 0 ||
    edl.entityScripts.length > 0 ||
    edl.deletedNames.length > 0 ||
    edl.values.length > 0;
  if (hasEdl) {
    b.edl.ensure();
    if (edl.hash !== null) {
      b.edl.setHash(edl.hash);
    }
    if (edl.atoms.length > 0) {
      b.edl.replaceAtoms(edl.atoms);
    }
    for (const [eid, bases] of edl.entityLineage) {
      b.edl.setEntityLineage(eid, bases);
    }
    if (edl.entityScripts.length > 0) {
      b.edl.syncEntityScripts(
        edl.entityScripts.map(([eid, src]) => ({ eid, src }))
      );
    }
    for (const [name, eid] of edl.deletedNames) {
      b.edl.putDeletedName(name, eid);
    }
    for (const [eid, saved] of edl.values) {
      b.edl.setValues(eid, saved);
    }
  }
};

const captureEngine = (b: StoreBackend): SnapshotEngine => ({
  receipts: b.engine.listReceipts().map(r => deepClone(r)),
  timers: b.engine.listTimers().map(t => ({ ...t })),
  waiting: b.engine.listWaiting().map(w => ({ ...w })),
  worldTime: b.engine.worldTime()
});

const loadEngine = (b: StoreBackend, engine: SnapshotEngine) => {
  const hasEngine =
    engine.worldTime !== 0 ||
    engine.timers.length > 0 ||
    engine.receipts.length > 0 ||
    engine.waiting.length > 0;
  if (hasEngine) {
    b.engine.ensure();
    if (engine.worldTime !== 0) {
      b.engine.setWorldTime(engine.worldTime);
    }
    for (const timer of engine.timers) {
      b.engine.restoreTimer(timer);
    }
    for (const receipt of engine.receipts) {
      b.engine.putReceipt(deepClone(receipt));
    }
    for (const waiting of engine.waiting) {
      b.engine.insertWaiting(waiting.actor, waiting.input);
    }
  }
};

const checkNonEmptyUtf8 = (value: unknown, label: string): string => {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    !value.isWellFormed()
  ) {
    throw new StoreError(
      'invalid_value',
      `${label} must be a non-empty valid UTF-8 string.`
    );
  }
  return value;
};

const checkUtf8 = (value: unknown, label: string): string => {
  if (typeof value !== 'string' || !value.isWellFormed()) {
    throw new StoreError(
      'invalid_value',
      `${label} must be a valid UTF-8 string.`
    );
  }
  return value;
};

const validateEngineSnapshot = (engine: SnapshotEngine) => {
  if (
    typeof engine.worldTime !== 'number' ||
    !Number.isSafeInteger(engine.worldTime) ||
    engine.worldTime < 0 ||
    engine.worldTime > MAX_WORLD_TIME
  ) {
    throw new StoreError(
      'invalid_value',
      `Snapshot engine.worldTime must be an integer from 0 to ${MAX_WORLD_TIME}.`
    );
  }
  for (const timer of engine.timers) {
    if (
      typeof timer.id !== 'number' ||
      !Number.isSafeInteger(timer.id) ||
      timer.id <= 0
    ) {
      throw new StoreError(
        'invalid_value',
        'Snapshot timer id must be a positive safe integer.'
      );
    }
    if (typeof timer.owner !== 'number' || !Number.isSafeInteger(timer.owner)) {
      throw new StoreError(
        'invalid_value',
        'Snapshot timer owner must be a safe integer.'
      );
    }
    if (
      typeof timer.at !== 'number' ||
      !Number.isSafeInteger(timer.at) ||
      timer.at < MIN_TIMER_AT ||
      timer.at > MAX_TIMER_AT
    ) {
      throw new StoreError(
        'invalid_value',
        `Snapshot timer at must be an integer from ${MIN_TIMER_AT} to ${MAX_TIMER_AT}.`
      );
    }
    checkNonEmptyUtf8(timer.script, 'Snapshot timer script');
    checkNonEmptyUtf8(timer.name, 'Snapshot timer name');
    checkNonEmptyUtf8(timer.message, 'Snapshot timer message');
    checkUtf8(timer.args, 'Snapshot timer args');
  }
  for (const receipt of engine.receipts) {
    checkNonEmptyUtf8(receipt.key, 'Step idempotency key');
    if (
      typeof receipt.worldTime !== 'number' ||
      !Number.isSafeInteger(receipt.worldTime) ||
      receipt.worldTime < 0 ||
      receipt.worldTime > MAX_WORLD_TIME
    ) {
      throw new StoreError(
        'invalid_value',
        `Snapshot receipt worldTime must be an integer from 0 to ${MAX_WORLD_TIME}.`
      );
    }
    if (receipt.hasResult) {
      checkJsonValue(receipt.result);
    }
  }
  for (const waiting of engine.waiting) {
    if (
      waiting.actor !== null &&
      (typeof waiting.actor !== 'number' ||
        !Number.isSafeInteger(waiting.actor))
    ) {
      throw new StoreError(
        'invalid_value',
        'Snapshot waiting actor must be null or a safe integer.'
      );
    }
    checkUtf8(waiting.input, 'Snapshot waiting input');
  }
};

const loadSnapshot = (
  snapshot: WorldSnapshot,
  store: Store,
  targetWorldId: string
) => {
  validateEngineSnapshot(snapshot.engine);
  const b = store.backend;
  // A Fork transformation can reach the destination through a closure.
  // Do not start or roll back a transaction belonging to the Host.
  assertIdle(store);
  store.transactions.begin('replacement');
  try {
    assertNoState(store);
    b.setWorldId(targetWorldId);

    // Entities first so all eid References resolve on write
    for (const eid of snapshot.entities) {
      ensureEntity(store, eid);
    }

    loadComponents(store, snapshot);
    loadEdl(b, snapshot.edl);
    if (snapshot.frameTime !== 0) {
      setFrameTime(store, snapshot.frameTime);
    }
    for (const [name, lastRun] of snapshot.systems) {
      b.recordSystemRun(name, lastRun);
    }

    loadHost(store, snapshot.host);
    loadEngine(b, snapshot.engine);

    commit(store);
  } catch (error) {
    try {
      rollback(store);
    } catch {
      // ignore secondary rollback failure
    }
    throw error;
  }

  // Discard transfer writes from the destination's Change set
  takeChanges(store);
};

/**
 * Restores a World from a committed `WorldSnapshot` into an empty destination
 * backend, preserving its World ID, committed state, receipts in the saved
 * state, and saved Waiting inputs (preserved in the destination so the engine's
 * restart path reports them as abandoned once). Requires a fresh positive
 * integer Writer generation.
 */
export const restoreWorld = (
  snapshot: WorldSnapshot,
  destination: Store | StoreBackend | undefined,
  options: RestoreWorldOptions
): RestoreWorldResult => {
  const generation = options?.writerGeneration;
  if (
    typeof generation !== 'number' ||
    !Number.isSafeInteger(generation) ||
    generation < 1
  ) {
    throw new StoreError(
      'authority_required',
      'Restoring a World requires a fresh positive integer writerGeneration.'
    );
  }
  const store = resolveDestination(destination);
  assertEmptyDestination(store);

  const worldId = normaliseWorldId(snapshot.worldId);
  loadSnapshot(snapshot, store, worldId);

  return {
    ignoredCustomTables: [...(snapshot.ignoredCustomTables ?? [])],
    store,
    writerGeneration: generation
  };
};

/**
 * Creates an isolated Fork of a World from a committed `WorldSnapshot` into an
 * empty destination backend: assigns a fresh World ID, preserves entity IDs,
 * components, References, EDL history, clocks, System schedules and timers,
 * copies Host collections with optional transformations, and clears Waiting
 * inputs, Step receipts and source Writer authority.
 */
export const forkWorld = (
  snapshot: WorldSnapshot,
  destination?: Store | StoreBackend,
  options: ForkWorldOptions = {}
): Store => {
  const sourceId = normaliseWorldId(snapshot.worldId);
  let targetId = generateWorldId();
  while (targetId === sourceId) {
    targetId = generateWorldId();
  }

  const store = resolveDestination(destination);
  assertEmptyDestination(store);

  const host = applyHostTransform(
    snapshot.host,
    options.transformHostCollections
  );
  // Select the Fork's state once, before validation and loading.
  const engine = { ...snapshot.engine, receipts: [], waiting: [] };
  loadSnapshot({ ...snapshot, engine, host }, store, targetId);
  return store;
};
