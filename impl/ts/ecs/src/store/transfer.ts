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
  begin,
  commit,
  define,
  defineCollection,
  ensureEntity,
  hostPut,
  openStore,
  putMany,
  rollback,
  setFrameTime,
  takeChanges,
  type Store
} from './index';
import { memoryBackend } from './memory';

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
  /** Fresh Writer authority established by the Host before resuming */
  writerAuthority: string;
};

export type RestoreWorldResult = {
  /** Saved Waiting inputs reported as abandoned on restart */
  abandonedWaiting: StoredWaiting[];
  store: Store;
  writerAuthority: string;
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
  /** Optional explicit new World ID (must differ from the source World ID) */
  worldId?: string;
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

const assertEmptyDestination = (store: Store) => {
  const b = store.backend;
  if (b.inTransaction()) {
    throw new StoreError(
      'uncommitted_transaction',
      'Cannot transfer into a destination with an open transaction.'
    );
  }
  if (
    b.entities().length > 0 ||
    b.definitions().length > 0 ||
    b.host.collections().size > 0 ||
    b.systemRuns().size > 0 ||
    b.engine.listTimers().length > 0 ||
    b.engine.listReceipts().length > 0 ||
    b.engine.listWaiting().length > 0
  ) {
    throw new StoreError(
      'lossy_transfer',
      'Destination World must be empty before Restore or Fork.'
    );
  }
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

  // Validate and apply explicit mappings for any custom SQL tables
  if (b.customTables) {
    const customNames = b.customTables.list();
    const mappings = options.customTables ?? {};
    const unmapped = customNames.filter(name => !(name in mappings));
    if (unmapped.length > 0) {
      throw new StoreError(
        'lossy_transfer',
        `Unmapped custom SQL table(s) cannot be transferred losslessly: ${unmapped.join(', ')}. Supply explicit mappings in customTables.`
      );
    }

    const ctx: CustomTableContext = {
      defineCollection: (name, keyType) => {
        const existing = host.collections[name];
        if (existing && existing !== keyType) {
          throw new StoreError(
            'invalid_value',
            `Host collection '${name}' already has key type '${existing}', cannot redeclare as '${keyType}'.`
          );
        }
        host.collections[name] = keyType;
        if (!(name in host.items)) {
          host.items[name] = [];
        }
      },
      put: (collection, key, value) => {
        if (!(collection in host.collections)) {
          throw new StoreError(
            'unknown_collection',
            `Host collection '${collection}' is not declared.`
          );
        }
        const entries = host.items[collection]!;
        const idx = entries.findIndex(([k]) => k === key);
        const cloned = deepClone(value);
        if (idx === -1) {
          entries.push([key, cloned]);
        } else {
          entries[idx] = [key, cloned];
        }
      }
    };

    for (const table of customNames) {
      const mapping = mappings[table]!;
      if (mapping === 'ignore') {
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

  const entities = b.entities();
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
    components,
    data,
    edl: {
      atoms,
      deletedNames,
      entityLineage,
      entityScripts,
      hash: b.edl.hash() ?? null,
      values
    },
    engine: {
      receipts: b.engine.listReceipts().map(r => deepClone(r)),
      timers: b.engine.listTimers().map(t => ({ ...t })),
      waiting: b.engine.listWaiting().map(w => ({ ...w })),
      worldTime: b.engine.worldTime()
    },
    entities,
    format: 2,
    frameTime: b.frameTime(),
    host,
    systems: [...b.systemRuns().entries()].sort(([a], [b]) =>
      a < b ? -1 : a > b ? 1 : 0
    ),
    worldId: b.worldId()
  };
};

const loadSnapshot = (
  snapshot: WorldSnapshot,
  store: Store,
  targetWorldId: string,
  host: SnapshotHost,
  includeEngineRecovery: boolean
) => {
  const b = store.backend;
  begin(store);
  try {
    b.setWorldId(targetWorldId);

    // 1. Entities first so all eid References resolve on write
    for (const eid of snapshot.entities) {
      ensureEntity(store, eid);
    }

    // 2. Component definitions and rows
    for (const comp of snapshot.components) {
      define(store, deepClone(comp));
    }
    for (const comp of snapshot.components) {
      const rows = snapshot.data[comp.name];
      if (rows && rows.length > 0) {
        putMany(store, comp.name, rows);
      }
    }

    // 3. EDL history (only ensure EDL tables if source had any EDL history)
    const { edl } = snapshot;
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

    // 4. Frame time and System schedules
    if (snapshot.frameTime !== 0) {
      setFrameTime(store, snapshot.frameTime);
    }
    for (const [name, lastRun] of snapshot.systems) {
      b.recordSystemRun(name, lastRun);
    }

    // 5. Host collections
    for (const [name, keyType] of Object.entries(host.collections)) {
      defineCollection(store, name, keyType);
      for (const [key, value] of host.items[name] ?? []) {
        hostPut(store, name, key, value);
      }
    }

    // 6. Engine state
    const { engine } = snapshot;
    const hasEngine =
      engine.worldTime !== 0 ||
      engine.timers.length > 0 ||
      (includeEngineRecovery &&
        (engine.receipts.length > 0 || engine.waiting.length > 0));
    if (hasEngine) {
      b.engine.ensure();
      if (engine.worldTime !== 0) {
        b.engine.setWorldTime(engine.worldTime);
      }
      for (const timer of engine.timers) {
        b.engine.restoreTimer(timer);
      }
      if (includeEngineRecovery) {
        for (const receipt of engine.receipts) {
          b.engine.putReceipt(deepClone(receipt));
        }
        for (const waiting of engine.waiting) {
          b.engine.insertWaiting(waiting.actor, waiting.input);
        }
      }
    }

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
 * state, and saved Waiting inputs (reported as abandoned on restart). Requires
 * fresh Writer authority.
 */
export const restoreWorld = (
  snapshot: WorldSnapshot,
  destination: Store | StoreBackend | undefined,
  options: RestoreWorldOptions
): RestoreWorldResult => {
  const authority = options?.writerAuthority;
  if (typeof authority !== 'string' || authority.trim().length === 0) {
    throw new StoreError(
      'authority_required',
      'Restoring a World requires a non-empty fresh writerAuthority.'
    );
  }
  const store = resolveDestination(destination);
  assertEmptyDestination(store);

  const worldId = normaliseWorldId(snapshot.worldId);
  loadSnapshot(snapshot, store, worldId, cloneHost(snapshot.host), true);

  return {
    abandonedWaiting: snapshot.engine.waiting.map(w => ({ ...w })),
    store,
    writerAuthority: authority
  };
};

/**
 * Creates an isolated Fork of a World from a committed `WorldSnapshot` into an
 * empty destination backend: assigns a new World ID, preserves entity IDs,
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
  let targetId: string;
  if (options.worldId === undefined) {
    targetId = generateWorldId();
    while (targetId === sourceId) {
      targetId = generateWorldId();
    }
  } else {
    targetId = normaliseWorldId(options.worldId);
    if (targetId === sourceId) {
      throw new StoreError(
        'invalid_value',
        'A Fork must receive a new World ID distinct from the source World ID.'
      );
    }
  }

  const store = resolveDestination(destination);
  assertEmptyDestination(store);

  const host = applyHostTransform(
    snapshot.host,
    options.transformHostCollections
  );
  loadSnapshot(snapshot, store, targetId, host, false);
  return store;
};
