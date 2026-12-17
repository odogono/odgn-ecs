import { expect, test } from 'bun:test';

import {
  inspectDefinitions,
  inspectEntities,
  inspectEntity
} from '@odgn/ecs/inspect';
import {
  closeStore,
  component,
  createEntity,
  define,
  put,
  takeChanges
} from '@odgn/ecs/store';

import {
  DatabaseType,
  createDatabase,
  openSqliteStore,
  sqliteDb
} from '../index';

test('inspection on a query-only connection leaves EDL storage uninitialised and changes intact', async () => {
  const store = openSqliteStore(
    await createDatabase({ type: DatabaseType.BUN })
  );
  try {
    const db = sqliteDb(store);
    define(store, component('tag', []));
    const id = createEntity(store);
    put(store, id, 'tag', {});
    const schema = () =>
      db.query('SELECT name FROM main.sqlite_master ORDER BY name');
    const before = schema();
    db.exec('PRAGMA query_only=ON');
    expect(inspectDefinitions(store).status).toBe('ok');
    expect(inspectEntities(store).status).toBe('ok');
    expect(inspectEntity(store, id)).toMatchObject({
      status: 'ok',
      value: { components: { tag: {} }, definitionName: null, lineage: [] }
    });
    expect(schema()).toEqual(before);
    db.exec('PRAGMA query_only=OFF');
    expect(takeChanges(store)).toEqual([[id, 'tag', 'added', {}]]);
  } finally {
    closeStore(store);
  }
});
