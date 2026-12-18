import { memoryBackend, openStore, type Store } from '../../store';
import type { StoreBackend } from '../../store/backend';

export type PortableBackendOptions = {
  /** Optional commit wrapper for forcing retries or commit failures in tests */
  onCommit?: (commit: () => void) => void;
  /** Optional setWorldTime wrapper for testing Step setup failures */
  onSetWorldTime?: (ms: number, setWorldTime: (ms: number) => void) => void;
  /** Optional takeChanges wrapper for testing post-rollback cleanup failures */
  onTakeChanges?: (
    takeChanges: () => ReturnType<StoreBackend['takeChanges']>
  ) => ReturnType<StoreBackend['takeChanges']>;
};

/**
 * Wraps any StoreBackend so callers see only the portable `StoreBackend`
 * contract (no `db`, no `selectSql`, `isSqlite` is false). Proves that
 * Store, EDL and engine operations never reach past the contract into SQLite.
 */
export const portableBackend = (
  inner: StoreBackend,
  options: PortableBackendOptions = {}
): StoreBackend => ({
  advanceEntityIdFloor: minId => inner.advanceEntityIdFloor(minId),
  begin: () => inner.begin(),
  close: () => inner.close(),
  commit: () =>
    options.onCommit ? options.onCommit(() => inner.commit()) : inner.commit(),
  createEntity: () => inner.createEntity(),
  define: (prev, next, changes) => inner.define(prev, next, changes),
  definition: name => inner.definition(name),
  definitions: () => inner.definitions(),
  deleteEntity: eid => inner.deleteEntity(eid),
  edl: {
    atomLineage: name => inner.edl.atomLineage(name),
    atomNames: () => inner.edl.atomNames(),
    deleteDeletedName: name => inner.edl.deleteDeletedName(name),
    deletedNames: () => inner.edl.deletedNames(),
    ensure: () => inner.edl.ensure(),
    entityLineage: eid => inner.edl.entityLineage(eid),
    hash: () => inner.edl.hash(),
    putDeletedName: (name, eid) => inner.edl.putDeletedName(name, eid),
    replaceAtoms: atoms => inner.edl.replaceAtoms(atoms),
    scriptOwners: () => inner.edl.scriptOwners(),
    setEntityLineage: (eid, bases) => inner.edl.setEntityLineage(eid, bases),
    setHash: hash => inner.edl.setHash(hash),
    setValues: (eid, values) => inner.edl.setValues(eid, values),
    syncEntityScripts: entries => inner.edl.syncEntityScripts(entries),
    values: eid => inner.edl.values(eid)
  },
  engine: {
    cancelTimer: (owner, script, name) =>
      inner.engine.cancelTimer(owner, script, name),
    deleteWaiting: id => inner.engine.deleteWaiting(id),
    ensure: () => inner.engine.ensure(),
    getReceipt: key => inner.engine.getReceipt(key),
    insertWaiting: (actor, input) => inner.engine.insertWaiting(actor, input),
    listReceipts: () => inner.engine.listReceipts(),
    listTimers: filter => inner.engine.listTimers(filter),
    listWaiting: () => inner.engine.listWaiting(),
    nextTimerAt: () => inner.engine.nextTimerAt(),
    pruneReceipts: opts => inner.engine.pruneReceipts(opts),
    putReceipt: r => inner.engine.putReceipt(r),
    removeTimer: id => inner.engine.removeTimer(id),
    restoreTimer: t => inner.engine.restoreTimer(t),
    scheduleTimer: t => inner.engine.scheduleTimer(t),
    setWorldTime: ms =>
      options.onSetWorldTime
        ? options.onSetWorldTime(ms, m => inner.engine.setWorldTime(m))
        : inner.engine.setWorldTime(ms),
    takeWaiting: () => inner.engine.takeWaiting(),
    worldTime: () => inner.engine.worldTime()
  },
  entities: () => inner.entities(),
  exists: eid => inner.exists(eid),
  frameTime: () => inner.frameTime(),
  host: {
    collections: () => inner.host.collections(),
    count: (c, t) => inner.host.count(c, t),
    define: (c, t) => inner.host.define(c, t),
    delete: (c, t, k) => inner.host.delete(c, t, k),
    get: (c, t, k) => inner.host.get(c, t, k),
    put: (c, t, k, v) => inner.host.put(c, t, k, v),
    scan: (c, t, opts) => inner.host.scan(c, t, opts)
  },
  insertEntity: eid => inner.insertEntity(eid),
  inTransaction: () => inner.inTransaction(),
  name: 'portable',
  peekChanges: () => inner.peekChanges(),
  presentState: () => inner.presentState(),
  recordSystemRun: (name, at) => inner.recordSystemRun(name, at),
  release: name => inner.release(name),
  remove: (c, eid) => inner.remove(c, eid),
  rollback: () => inner.rollback(),
  rollbackTo: name => inner.rollbackTo(name),
  savepoint: name => inner.savepoint(name),
  select: (q, selected) => inner.select(q, selected),
  setFrameTime: time => inner.setFrameTime(time),
  setWorldId: id => inner.setWorldId(id),
  systemRuns: () => inner.systemRuns(),
  takeChanges: () =>
    options.onTakeChanges
      ? options.onTakeChanges(() => inner.takeChanges())
      : inner.takeChanges(),
  worldId: () => inner.worldId(),
  write: (c, rows) => inner.write(c, rows)
});

/**
 * A storage backend the shared corpus runs against. Each runner repeats its
 * suites once per backend, so a new backend joins the corpus by being added
 * to `backends`.
 */
export type CorpusBackend = {
  name: string;
  /** Opens a fresh, empty store */
  open: () => Promise<Store>;
  /** Options `createWorld` takes to open a fresh World on this backend */
  worldOptions: () => Promise<{ backend: StoreBackend }>;
};

/** Run the same cases directly and through the portable Store contract. */
export const corpusBackends = (
  name: string,
  create: () => StoreBackend | Promise<StoreBackend>
): CorpusBackend[] => {
  const entry = (
    name: string,
    open: () => StoreBackend | Promise<StoreBackend>
  ): CorpusBackend => ({
    name,
    open: async () => openStore(await open()),
    worldOptions: async () => ({ backend: await open() })
  });
  return [
    entry(name, create),
    entry('portable', async () => portableBackend(await create()))
  ];
};

export const backends = corpusBackends('memory', memoryBackend);
