import { afterEach, beforeEach, describe, expect, test } from 'bun:test';

import {
  addComponent,
  addComponents,
  defineComponent,
  s
} from '../../component';
import { StoreError, entities, get, put } from '../../store';
import { createWorld } from '../../world';
import type { CorpusBackend } from './backends';

const described = defineComponent({
  id: 'described' as const,
  schema: {
    name: s.string(),
    note: s.string().optional()
  }
});

const stats = defineComponent({
  id: 'stats' as const,
  schema: {
    hp: s.int().default(10),
    label: s.string().optional().default('plain'),
    tags: s.array('string').optional()
  }
});

const expectStoreCode = (fn: () => unknown, code: string) => {
  let caught: unknown;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(StoreError);
  expect((caught as StoreError).code).toBe(code);
};

export const worldValidationCases = (backend: CorpusBackend) => {
  const open = async () =>
    createWorld([described, stats], await backend.worldOptions());

  describe(`${backend.name} World API property validation (E3, E5, S7)`, () => {
    let world: Awaited<ReturnType<typeof open>>;

    beforeEach(async () => {
      world = await open();
    });

    afterEach(async () => {
      await world.close();
    });

    test('world.create refuses unknown properties and missing/null required properties before allocating an entity', () => {
      expectStoreCode(
        () =>
          world.create({
            described: { name: 'A', zz: 1 } as never
          }),
        'unknown_property'
      );
      expectStoreCode(
        () => world.create({ described: {} as never }),
        'missing_value'
      );
      expectStoreCode(
        () => world.create({ described: { name: null } as never }),
        'missing_value'
      );
      expectStoreCode(
        () => world.create({ stats: { hp: null } as never }),
        'missing_value'
      );
      expect(entities(world.store)).toEqual([]);
    });

    test('world.create applies declared defaults, keeps omitted optional properties as null, and lets explicit null bypass defaults', () => {
      const a = world.create({
        described: { name: 'A' },
        stats: { label: null as never }
      });
      expect(a.described).toEqual({ name: 'A', note: null as never });
      expect(a.stats).toEqual({
        hp: 10,
        label: null as never,
        tags: null as never
      });

      world.flush();
      expect(get(world.store, a.id, 'described')).toEqual({
        name: 'A',
        note: null
      });
      expect(get(world.store, a.id, 'stats')).toEqual({
        hp: 10,
        label: null,
        tags: null
      });
    });

    test('addComponent, addComponents and proxy assignment refuse unknown properties and missing/null required values', () => {
      const e = world.create({
        described: { name: 'A' },
        stats: {}
      });
      world.flush();

      const live = world.query({
        entity: e,
        with: ['described', 'stats']
      })!;

      // Unknown property on component proxy field assignment
      expectStoreCode(() => {
        (live.described as Record<string, unknown>).zz = 1;
      }, 'unknown_property');
      expect('zz' in live.described).toBe(false);

      // Required property set to null through component proxy
      expectStoreCode(() => {
        (live.described as Record<string, unknown>).name = null;
      }, 'missing_value');
      expect(live.described.name).toBe('A');

      // Unknown property / missing value on entity proxy replacement
      expectStoreCode(() => {
        (live as Record<string, unknown>).described = { name: 'B', zz: 1 };
      }, 'unknown_property');
      expectStoreCode(() => {
        (live as Record<string, unknown>).described = {};
      }, 'missing_value');
      expectStoreCode(() => {
        (live as Record<string, unknown>).stats = { hp: null };
      }, 'missing_value');

      // addComponent / addComponents
      expectStoreCode(
        () => addComponent(live, 'described', { name: 'B', zz: 1 } as never),
        'unknown_property'
      );
      expectStoreCode(
        () => addComponents(live, { described: {} as never }),
        'missing_value'
      );

      // Store and dirty state remain untouched
      expect(world.dirtyEntities.size).toBe(0);
      expect(get(world.store, e.id, 'described')).toEqual({
        name: 'A',
        note: null
      });
    });

    test('direct Store writes and World writes roll back cleanly inside a savepoint after refusal', () => {
      const e = world.create({ described: { name: 'Before' } });
      world.flush();

      expect(() =>
        world.inSavepoint('sp', () => {
          put(world.store, e.id, 'described', { name: 'Changed' });
          put(world.store, e.id, 'described', { name: 'Bad', zz: 1 });
        })
      ).toThrow(StoreError);
      expect(get(world.store, e.id, 'described')).toEqual({
        name: 'Before',
        note: null
      });

      expect(() =>
        world.inSavepoint('sp', () => {
          const live = world.query({ entity: e, with: ['described'] })!;
          live.described.name = 'Pending';
          world.flush();
          live.described = {} as never;
        })
      ).toThrow(StoreError);
      expect(get(world.store, e.id, 'described')).toEqual({
        name: 'Before',
        note: null
      });
    });
  });
};
