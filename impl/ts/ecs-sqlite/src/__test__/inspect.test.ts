import { expect, test } from 'bun:test';

import {
  inspectDefinitions,
  inspectEntities,
  inspectEntity,
  inspectReferences
} from '@odgn/ecs/inspect';
import {
  closeStore,
  component,
  createEntity,
  define,
  put,
  takeChanges
} from '@odgn/ecs/store';
import { createWorld } from '@odgn/ecs/world';

import {
  DatabaseType,
  createDatabase,
  openSqliteStore,
  registerSqliteBackend,
  sqliteDb
} from '../index';

test('inspection on a query-only connection leaves EDL storage uninitialised and changes intact', async () => {
  const store = openSqliteStore(
    await createDatabase({ type: DatabaseType.BUN })
  );
  try {
    const db = sqliteDb(store);
    define(store, component('tag', [{ name: 'to', type: 'eid' }]));
    const id = createEntity(store);
    put(store, id, 'tag', { to: id });
    const schema = () =>
      db.query('SELECT name FROM main.sqlite_master ORDER BY name');
    const before = schema();
    db.exec('PRAGMA query_only=ON');
    expect(inspectDefinitions(store).status).toBe('ok');
    expect(inspectEntities(store).status).toBe('ok');
    expect(inspectEntity(store, id)).toMatchObject({
      status: 'ok',
      value: {
        components: { tag: { to: id } },
        definitionName: null,
        lineage: []
      }
    });
    const incoming = inspectReferences(store, id, 'incoming');
    expect(incoming).toMatchObject({
      status: 'ok',
      value: [
        { component: 'tag', holder: { id }, property: 'to', target: { id } }
      ]
    });
    expect(inspectReferences(store, id, 'outgoing')).toEqual(incoming);
    expect(schema()).toEqual(before);
    db.exec('PRAGMA query_only=OFF');
    expect(takeChanges(store)).toEqual([[id, 'tag', 'added', { to: id }]]);
  } finally {
    closeStore(store);
  }
});

test('a query-only connection reads live EDL names and Lineage', async () => {
  registerSqliteBackend();
  const world = await createWorld([], {
    path: ':memory:',
    type: DatabaseType.BUN
  });
  try {
    world.executeEDL('atom door {}\nentity gate: door {}');
    const id = world.getDefinitionNames().get('gate')!;
    sqliteDb(world).exec('PRAGMA query_only=ON');
    const page = inspectEntities(world);
    if (page.status !== 'ok') {
      throw new Error('unexpected busy inspection');
    }
    expect(page.value.map(entity => entity.id)).toEqual([id]);
    expect(inspectEntity(world, id)).toMatchObject({
      status: 'ok',
      value: {
        definitionName: 'gate',
        id,
        lifetime: page.value[0]!.lifetime,
        lineage: ['door']
      }
    });
  } finally {
    await world.close();
  }
});
