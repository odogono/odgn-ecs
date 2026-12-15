import { describe, expect, test } from 'bun:test';

import { portableBackend } from '../../__test__/support/backends';
import { defineComponent, s } from '../../component';
import { DatabaseType, createDatabase } from '../../db';
import { createFrameLoop } from '../../loop';
import { createWorld } from '../../world';
import {
  begin,
  component,
  createEntity,
  define,
  get,
  getComponent,
  openStore,
  put,
  query,
  release,
  rollback,
  rollbackTo,
  savepoint
} from '../index';
import { sqliteBackend } from '../sqlite';

const open = async () =>
  openStore(await createDatabase({ type: DatabaseType.BUN }));

describe('the store over the SQLite backend', () => {
  test('reads a component whose name is also a table alias', async () => {
    const store = await open();
    define(store, component('e', [{ name: 'n', type: 'int' }]));
    const eid = createEntity(store);
    put(store, eid, 'e', { n: 1 });
    expect(get(store, eid, 'e')).toEqual({ n: 1 });
    expect(query(store, { where: [['e', 'n', 1]] })).toEqual([eid]);
  });

  test('refuses a malformed condition on an undefined component', async () => {
    const store = await open();
    expect(() =>
      query(store, { where: [['missing', 'x', 'bad', 1]] as never })
    ).toThrow(TypeError);
  });

  test('a second Store over the backend sees the definitions', async () => {
    const store = await open();
    define(store, component('tag', []));
    const again = openStore(store.backend);
    const eid = createEntity(again);
    put(again, eid, 'tag', {});
    expect(get(again, eid, 'tag')).toEqual({});
  });

  test('reports a failure that is no constraint as sqlite', async () => {
    const store = await open();
    define(store, component('stats', [{ name: 'hp', type: 'int' }]));
    const eid = createEntity(store);
    store.db.exec('PRAGMA query_only = ON');
    expect(() => put(store, eid, 'stats', { hp: 1 })).toThrow(
      expect.objectContaining({ code: 'sqlite' })
    );
    expect(() => rollback(store)).toThrow(
      expect.objectContaining({ code: 'sqlite' })
    );
  });

  test('restores getComponent and store.components on rollback and rollbackTo', async () => {
    const store = await open();
    define(store, component('stats', [{ name: 'hp', type: 'int' }]));

    begin(store);
    savepoint(store, 'inner');
    define(store, component('tag', []));
    define(
      store,
      component('stats', [
        { name: 'hp', type: 'int' },
        { name: 'mana', type: 'int' }
      ])
    );
    expect(getComponent(store, 'tag')).toBeDefined();
    expect(getComponent(store, 'stats')?.columns.map(c => c.name)).toEqual([
      'hp',
      'mana'
    ]);
    release(store, 'inner');
    rollback(store);

    expect(getComponent(store, 'tag')).toBeUndefined();
    expect(store.components.has('tag')).toBe(false);
    expect(getComponent(store, 'stats')?.columns.map(c => c.name)).toEqual([
      'hp'
    ]);

    savepoint(store, 's');
    define(store, component('tag', []));
    rollbackTo(store, 's');
    expect(getComponent(store, 'tag')).toBeUndefined();
    expect(store.components.has('tag')).toBe(false);
  });

  test('createWorld accepts a SQLite backend or a portable backend and runs Frames', async () => {
    const pos = defineComponent({
      id: 'pos' as const,
      schema: { x: s.int() }
    });

    const db1 = await createDatabase({ type: DatabaseType.BUN });
    const sqliteWorld = await createWorld([pos], {
      backend: sqliteBackend(db1)
    });
    sqliteWorld.advanceTime(10);
    expect(sqliteWorld.time).toBe(10);
    await sqliteWorld.close();

    const db2 = await createDatabase({ type: DatabaseType.BUN });
    const portableWorld = await createWorld([pos], {
      backend: portableBackend(sqliteBackend(db2))
    });
    const loop = createFrameLoop(
      portableWorld,
      [
        {
          name: 'tick',
          run: w => {
            w.create({ pos: { x: 1 } });
          }
        }
      ],
      { frameMs: 16 }
    );
    loop.frame();
    expect(portableWorld.time).toBe(16);
    expect(portableWorld.queryAll({ with: ['pos'] })).toHaveLength(1);
    await portableWorld.close();
  });
});
