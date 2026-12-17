import { expect, test } from 'bun:test';

import { putWorldTime } from '@odgn/ecs/engine';
import {
  inspectChanges,
  inspectClocks,
  inspectDefinitions,
  inspectEntities,
  inspectEntity,
  inspectReferences,
  inspectSchedules
} from '@odgn/ecs/inspect';
import {
  armSystems,
  closeStore,
  component,
  createEntity,
  define,
  nextDue,
  put,
  setFrameTime,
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

test('fresh and populated clocks and schedules are query-only and never arm a System', async () => {
  const store = openSqliteStore(
    await createDatabase({ type: DatabaseType.BUN })
  );
  try {
    const db = sqliteDb(store);
    const system = { every: 10, name: 'pulse' };
    const unseen = { every: 1, name: 'later' };
    const schema = () =>
      db.query('SELECT name FROM main.sqlite_master ORDER BY name');
    for (const populated of [false, true]) {
      if (populated) {
        putWorldTime(store, 45);
        setFrameTime(store, 12.5);
        armSystems(store, [system], 7);
      }
      const before = schema();
      db.exec('PRAGMA query_only=ON');
      expect(inspectChanges(store)).toEqual({ status: 'ok', value: [] });
      expect(inspectClocks(store)).toEqual({
        status: 'ok',
        value: {
          engineWorldTimeMs: populated ? 45 : 0,
          frameTimeMs: populated ? 12.5 : 0
        }
      });
      expect(inspectSchedules(store, [system, unseen], 'caller')).toEqual({
        status: 'ok',
        value: [
          {
            ...system,
            nextDue: populated ? 17 : null,
            recordedAt: populated ? 7 : null,
            timeSource: 'caller'
          },
          { ...unseen, nextDue: null, recordedAt: null, timeSource: 'caller' }
        ]
      });
      expect(nextDue(store, [unseen])).toBeUndefined();
      expect(schema()).toEqual(before);
      db.exec('PRAGMA query_only=OFF');
    }
  } finally {
    closeStore(store);
  }
});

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
    const changes = inspectChanges(store);
    expect(changes).toMatchObject({
      status: 'ok',
      value: [{ component: 'tag', data: { to: id }, id, kind: 'added' }]
    });
    expect(inspectChanges(store)).toEqual(changes);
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
