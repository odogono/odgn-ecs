import { corpusBackends } from '#ecs-test-support/backends';

import { DatabaseType, createDatabase, sqliteBackend } from '../../index';

export const backends = corpusBackends('sqlite', async () =>
  sqliteBackend(await createDatabase({ type: DatabaseType.BUN }))
);
