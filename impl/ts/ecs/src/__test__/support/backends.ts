import { DatabaseType, createDatabase } from '../../db';
import { ident, openStore, type Eid, type Store } from '../../store';

/**
 * A storage backend the shared corpus runs against. Each runner repeats its
 * suites once per backend, so a new backend joins the corpus by being added
 * to `backends`. The operations here are the ones the store doesn't yet offer
 * in its own terms.
 */
export type CorpusBackend = {
  begin: (store: Store) => void;
  close: (store: Store) => void;
  commit: (store: Store) => void;
  /** Every entity, in ascending id order */
  entities: (store: Store) => Eid[];
  name: string;
  /** Opens a fresh, empty store */
  open: () => Promise<Store>;
  release: (store: Store, name: string) => void;
  rollback: (store: Store) => void;
  /** Rolls back to the savepoint and ends it */
  rollbackTo: (store: Store, name: string) => void;
  savepoint: (store: Store, name: string) => void;
  /** What `createWorld` takes to open a World on this backend */
  worldOptions: { path: string; type: DatabaseType };
};

const sqlite: CorpusBackend = {
  begin: store => store.db.exec('BEGIN IMMEDIATE'),
  close: store => store.db.close(),
  commit: store => store.db.exec('COMMIT'),
  entities: store =>
    (
      store.db.query('SELECT eid FROM entities ORDER BY eid') as {
        eid: Eid;
      }[]
    ).map(r => r.eid),
  name: 'sqlite',
  open: async () => openStore(await createDatabase({ type: DatabaseType.BUN })),
  release: (store, name) => store.db.exec(`RELEASE ${ident(name)}`),
  rollback: store => store.db.exec('ROLLBACK'),
  rollbackTo: (store, name) => {
    store.db.exec(`ROLLBACK TO ${ident(name)}`);
    store.db.exec(`RELEASE ${ident(name)}`);
  },
  savepoint: (store, name) => store.db.exec(`SAVEPOINT ${ident(name)}`),
  worldOptions: { path: ':memory:', type: DatabaseType.BUN }
};

export const backends: CorpusBackend[] = [sqlite];
