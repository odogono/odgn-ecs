import { afterEach, beforeEach, describe, expect, test } from 'bun:test';

import { defineComponent, s } from '../../component';
import { createFrameLoop } from '../../loop';
import {
  begin,
  commit,
  createEntity,
  deleteEntity,
  entityGeneration,
  get,
  release,
  rollback,
  rollbackTo,
  savepoint,
  takeChanges
} from '../../store';
import { createWorld } from '../../world';
import type { CorpusBackend } from './backends';

const item = defineComponent({
  id: 'item',
  schema: { value: s.int().unique() }
});

export const rollbackCases = (backend: CorpusBackend) => {
  const open = async () => createWorld([item], await backend.worldOptions());
  describe(`${backend.name} Store rollback`, () => {
    let world: Awaited<ReturnType<typeof open>>;
    beforeEach(async () => {
      world = await open();
    });
    afterEach(async () => {
      await world.close();
    });

    const periodic = (runs: number[]) =>
      createFrameLoop(
        world,
        [
          {
            every: 1,
            name: 'periodic',
            run: () => {
              runs.push(world.time);
            }
          }
        ],
        { frameMs: 1 }
      );

    test('full rollback of a transaction opened by a savepoint rewinds the schedule', () => {
      const runs: number[] = [];
      const loop = periodic(runs);
      loop.frame();
      savepoint(world.store, 'outer');
      loop.frame();
      rollback(world.store);
      expect(world.time).toBe(1);
      loop.frame();
      expect(runs).toEqual([2, 2]);
    });

    test('a loop created inside a released savepoint participates in outer rollback', () => {
      const runs: number[] = [];
      begin(world.store);
      savepoint(world.store, 'inner');
      const loop = periodic(runs);
      loop.frame();
      loop.frame();
      release(world.store, 'inner');
      rollback(world.store);
      loop.frame();
      loop.frame();
      expect(runs).toEqual([2, 2]);
    });

    test('the discard interval counts only surviving Frames', () => {
      const loop = createFrameLoop(
        world,
        [
          {
            name: 'add',
            run: () => {
              world.create({ item: { value: world.time } });
            }
          }
        ],
        { discardEvery: 2, frameMs: 1 }
      );
      savepoint(world.store, 'outer');
      savepoint(world.store, 'inner');
      loop.frame();
      rollbackTo(world.store, 'outer');
      loop.frame();
      expect(takeChanges(world.store)).toHaveLength(1);
      loop.frame();
      expect(takeChanges(world.store)).toEqual([]);
    });

    test('independent loops rewind to the newest matching savepoint, then the outer one', () => {
      const a: number[] = [];
      const b: number[] = [];
      const first = periodic(a);
      const second = periodic(b);
      first.frame();
      second.frame();
      savepoint(world.store, 'same');
      first.frame();
      savepoint(world.store, 'same');
      second.frame();
      first.frame();
      rollbackTo(world.store, 'same');
      expect(world.time).toBe(3);
      second.frame();
      first.frame();
      rollbackTo(world.store, 'same');
      first.frame();
      second.frame();
      expect(a).toEqual([3, 5, 5, 3]);
      expect(b).toEqual([4, 4, 4]);
    });

    test('failed flush retains pending writes for retry inside a Host savepoint named ecs_flush', () => {
      const e = world.create({ item: { value: 1 } });
      world.create({ item: { value: 2 } });
      world.flush();
      const held = e.item;
      savepoint(world.store, 'ecs_flush');
      held.value = 2;
      expect(() => world.flush()).toThrow();
      expect(held.value).toBe(2);
      expect(get(world.store, e.id, 'item')).toEqual({ value: 1 });
      held.value = 3;
      world.flush();
      expect(get(world.store, e.id, 'item')).toEqual({ value: 3 });
      rollbackTo(world.store, 'ecs_flush');
      expect(e.item).toBe(held);
      expect(held.value).toBe(1);
    });

    test('release includes open descendants and keeps the earliest generation and proxy data', () => {
      const { store } = world;
      const e = world.create({ item: { value: 1 } });
      world.flush();
      const held = e.item;
      const id = createEntity(store);
      const original = entityGeneration(store, id);
      begin(store);
      savepoint(store, 'middle');
      deleteEntity(store, id);
      expect(createEntity(store)).toBe(id);
      savepoint(store, 'inner');
      held.value = 7;
      world.flush();
      deleteEntity(store, id);
      expect(createEntity(store)).toBe(id);
      const abandoned = entityGeneration(store, id);
      release(store, 'middle');
      rollback(store);
      expect(entityGeneration(store, id)).toBe(original);
      expect(e.item).toBe(held);
      expect(held.value).toBe(1);
      begin(store);
      deleteEntity(store, id);
      expect(createEntity(store)).toBe(id);
      commit(store);
      expect(entityGeneration(store, id)).toBeGreaterThan(abandoned);
    });
  });
};
