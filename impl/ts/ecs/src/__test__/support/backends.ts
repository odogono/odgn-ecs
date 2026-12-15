import { DatabaseType, createDatabase } from '../../db';
import { openStore, type Store } from '../../store';

/**
 * A storage backend the shared corpus runs against. Each runner repeats its
 * suites once per backend, so a new backend joins the corpus by being added
 * to `backends`.
 */
export type CorpusBackend = {
  name: string;
  /** Opens a fresh, empty store */
  open: () => Promise<Store>;
  /** What `createWorld` takes to open a World on this backend */
  worldOptions: { path: string; type: DatabaseType };
};

const sqlite: CorpusBackend = {
  name: 'sqlite',
  open: async () => openStore(await createDatabase({ type: DatabaseType.BUN })),
  worldOptions: { path: ':memory:', type: DatabaseType.BUN }
};

export const backends: CorpusBackend[] = [sqlite];
