import { registerSqliteBackend, type DatabaseType } from '@odgn/ecs-sqlite';

export const sqliteOptions = (dbType: DatabaseType, path = ':memory:') => {
  registerSqliteBackend();
  return { dbType, path };
};
