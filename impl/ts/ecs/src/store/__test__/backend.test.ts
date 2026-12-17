import { describe, expect, test } from 'bun:test';

import { portableBackend } from '../../__test__/support/backends';
import { defineComponent, s } from '../../component';
import { createFrameLoop } from '../../loop';
import { createWorld } from '../../world';
import {
  begin,
  component,
  createEntity,
  define,
  get,
  getComponent,
  memoryBackend,
  openStore,
  put,
  query,
  release,
  rollback,
  rollbackTo,
  savepoint
} from '../index';

const open = () => openStore();

describe('the store over the portable backend contract', () => {
  test('reads a component whose name is also a table alias', () => {
    const store = open();
    define(store, component('e', [{ name: 'n', type: 'int' }]));
    const eid = createEntity(store);
    put(store, eid, 'e', { n: 1 });
    expect(get(store, eid, 'e')).toEqual({ n: 1 });
    expect(query(store, { where: [['e', 'n', 1]] })).toEqual([eid]);
  });

  test('refuses a malformed condition on an undefined component', () => {
    const store = open();
    expect(() =>
      query(store, { where: [['missing', 'x', 'bad', 1]] as never })
    ).toThrow(TypeError);
  });

  test('Stores over one backend share allocation across rollback', () => {
    const store = open();
    const second = openStore(store.backend);
    begin(store);
    const rolledBack = createEntity(store);
    rollback(store);
    expect(createEntity(second)).toBe(rolledBack + 1);
    expect(createEntity(store)).toBe(rolledBack + 2);
  });

  test('a second Store over the backend sees the definitions', () => {
    const store = open();
    define(store, component('tag', []));
    const again = openStore(store.backend);
    const eid = createEntity(again);
    put(again, eid, 'tag', {});
    expect(get(again, eid, 'tag')).toEqual({});
  });

  test('restores getComponent and store.components on rollback and rollbackTo', () => {
    const store = open();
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

  test('createWorld accepts a memory backend or a portable backend and runs Frames', async () => {
    const pos = defineComponent({
      id: 'pos' as const,
      schema: { x: s.int() }
    });

    const memWorld = await createWorld([pos], {
      backend: memoryBackend()
    });
    memWorld.advanceTime(10);
    expect(memWorld.time).toBe(10);
    await memWorld.close();

    const portableWorld = await createWorld([pos], {
      backend: portableBackend(memoryBackend())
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
