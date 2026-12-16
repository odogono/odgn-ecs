import { describe, expect, test } from 'bun:test';

import { defineComponent, s } from '../../component';
import { eventComponent, runEvents, scheduleEvent } from '../../events';
import { createFrameLoop } from '../../loop';
import { createWorld } from '../../world';
import {
  StoreError,
  closeStore,
  component,
  createEntity,
  define,
  get,
  openStore,
  put
} from '../index';

const pos = defineComponent({
  id: 'pos',
  schema: { x: s.int(), y: s.int() }
});

describe('in-memory Worlds', () => {
  test('openStore() and createWorld() default to a fresh private memory backend', async () => {
    const store = openStore();
    expect(store.backend.name).toBe('memory');
    closeStore(store);

    const world = await createWorld([pos]);
    expect(world.store.backend.name).toBe('memory');
    await world.close();
  });

  test('closing a memory World discards its state', () => {
    const store = openStore();
    define(store, component('tag', [{ name: 'label', type: 'string' }]));
    const eid = createEntity(store);
    put(store, eid, 'tag', { label: 'a' });
    expect(get(store, eid, 'tag')).toEqual({ label: 'a' });

    closeStore(store);
    expect(() => get(store, eid, 'tag')).toThrow(StoreError);
  });

  test('simultaneous memory Worlds are completely isolated', async () => {
    const a = await createWorld([pos]);
    const b = await createWorld([pos]);

    const eA = a.create({ pos: { x: 1, y: 2 } });
    a.flush();
    const eB = b.create({ pos: { x: 9, y: 8 } });
    b.flush();

    expect(eA.id).toBe(1);
    expect(eB.id).toBe(1);
    expect(a.queryAll({ with: ['pos'] }).map(e => e.pos)).toEqual([
      { x: 1, y: 2 }
    ]);
    expect(b.queryAll({ with: ['pos'] }).map(e => e.pos)).toEqual([
      { x: 9, y: 8 }
    ]);

    a.delete(eA);
    a.flush();
    expect(a.queryAll({ with: ['pos'] })).toEqual([]);
    expect(b.queryAll({ with: ['pos'] }).map(e => e.pos)).toEqual([
      { x: 9, y: 8 }
    ]);

    await a.close();
    await b.close();
  });

  test('requesting an unavailable backend fails clearly and never falls back to memory', async () => {
    await expect(
      createWorld([pos], { path: ':memory:' })
    ).rejects.toMatchObject({ code: 'unavailable_backend' });

    await expect(
      createWorld([pos], { backend: 'sqlite' })
    ).rejects.toMatchObject({ code: 'unavailable_backend' });

    await expect(createWorld([pos], { type: 'bun' })).rejects.toMatchObject({
      code: 'unavailable_backend'
    });

    await expect(
      createWorld([pos], { backend: 'memory', path: ':memory:' })
    ).rejects.toThrow(/Cannot combine/);

    await expect(
      createWorld([pos], { backend: 'mnesia' })
    ).rejects.toMatchObject({ code: 'unavailable_backend' });
  });

  test('TypeScript extensions (proxies, ChangeScope, Frame loop, Events, JSON) run in a default memory World', async () => {
    const world = await createWorld([pos, eventComponent]);
    expect(world.store.backend.name).toBe('memory');

    const e = world.create({ pos: { x: 0, y: 0 } });
    world.flush();

    // ChangeScope commit + discard
    const discarded = world.openChanges();
    discarded.run(() => {
      e.pos.x = 99;
    });
    discarded.discard();
    world.flush();
    expect(get(world.store, e.id, 'pos')).toEqual({ x: 0, y: 0 });

    // Frame loop + Events
    scheduleEvent(world, 'bump', { dx: 5 }, 0);
    world.flush();
    const loop = createFrameLoop(
      world,
      [
        {
          name: 'move',
          run: () => {
            runEvents(world, ['bump'], ev => {
              const cur = world.query({ with: ['pos'] })!;
              cur.pos.x += (ev.payload as { dx: number }).dx;
            });
          }
        }
      ],
      { frameMs: 16 }
    );
    loop.frame();
    expect(get(world.store, e.id, 'pos')).toEqual({ x: 5, y: 0 });
    expect(world.time).toBe(16);

    // JSON export + import into a second default memory World
    const snapshot = world.saveToJSON();
    const copy = await createWorld([pos, eventComponent]);
    copy.loadFromJSON(snapshot);
    expect(get(copy.store, e.id, 'pos')).toEqual({ x: 5, y: 0 });

    await world.close();
    await copy.close();
  });
});
