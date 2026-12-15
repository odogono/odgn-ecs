import { DatabaseType, createDatabase } from '../../db';
import { openStore, type Store } from '../../store';
import type { StoreBackend } from '../../store/backend';
import { sqliteBackend } from '../../store/sqlite';

/**
 * Wraps any StoreBackend so callers see only the portable `StoreBackend`
 * contract (no `db`, no `selectSql`, `isSqlite` is false). Proves that
 * Store and EDL operations never reach past the contract into SQLite.
 */
export const portableBackend = (inner: StoreBackend): StoreBackend => ({
  begin: () => inner.begin(),
  close: () => inner.close(),
  commit: () => inner.commit(),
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
  entities: () => inner.entities(),
  exists: eid => inner.exists(eid),
  name: 'portable',
  recordSystemRun: (name, at) => inner.recordSystemRun(name, at),
  release: name => inner.release(name),
  remove: (c, eid) => inner.remove(c, eid),
  rollback: () => inner.rollback(),
  rollbackTo: name => inner.rollbackTo(name),
  savepoint: name => inner.savepoint(name),
  select: (q, selected) => inner.select(q, selected),
  systemRuns: () => inner.systemRuns(),
  takeChanges: () => inner.takeChanges(),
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
  worldOptions: () => Promise<
    { backend: StoreBackend } | { path: string; type: DatabaseType }
  >;
};

const sqlite: CorpusBackend = {
  name: 'sqlite',
  open: async () => openStore(await createDatabase({ type: DatabaseType.BUN })),
  worldOptions: async () => ({ path: ':memory:', type: DatabaseType.BUN })
};

const portable: CorpusBackend = {
  name: 'portable',
  open: async () =>
    openStore(
      portableBackend(
        sqliteBackend(await createDatabase({ type: DatabaseType.BUN }))
      )
    ),
  worldOptions: async () => ({
    backend: portableBackend(
      sqliteBackend(await createDatabase({ type: DatabaseType.BUN }))
    )
  })
};

export const backends: CorpusBackend[] = [sqlite, portable];
