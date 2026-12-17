import { afterEach, beforeEach, describe, expect, test } from 'bun:test';

import {
  addComponent,
  defineComponent,
  removeComponent,
  s
} from '../../component';
import { createWorld } from '../../world';
import type { CorpusBackend } from './backends';

const pos = defineComponent({
  id: 'pos' as const,
  schema: {
    x: s.int(),
    y: s.int().default(0)
  }
});

const tag = defineComponent({
  id: 'tag' as const,
  schema: {
    label: s.string().caseInsensitive(),
    note: s.string().optional(),
    rank: s.int().optional()
  }
});

const meta = defineComponent({
  id: 'meta' as const,
  schema: {
    active: s.boolean().default(true),
    at: s.datetime().optional(),
    tags: s.array('string').default([])
  }
});

export const pendingQueryCases = (backend: CorpusBackend) => {
  const open = async () =>
    createWorld([pos, tag, meta], await backend.worldOptions());

  describe(`${backend.name} World pending-write queries`, () => {
    let world: Awaited<ReturnType<typeof open>>;

    beforeEach(async () => {
      world = await open();
    });

    afterEach(async () => {
      await world.close();
    });

    test('applies dirty field writes to selection and ordering before and after flush (issue #75)', () => {
      world.create({ pos: { x: 1 } });
      world.flush();
      const read = () => world.query({ with: ['pos'] })!;
      world.create({ pos: { x: 2 } });
      world.flush();

      read().pos.x = 3;

      const values = (x: number) =>
        world
          .queryAll({ where: [['pos', 'x', x]], with: ['pos'] })
          .map(row => row.pos.x);
      const ordered = () =>
        world
          .queryAll({ orderBy: [['pos', 'x']], with: ['pos'] })
          .map(row => row.pos.x);

      expect(values(1)).toEqual([]);
      expect(values(3)).toEqual([3]);
      expect(ordered()).toEqual([2, 3]);

      world.flush();

      expect(values(1)).toEqual([]);
      expect(values(3)).toEqual([3]);
      expect(ordered()).toEqual([2, 3]);
    });

    test('applies pending membership for creates, adds, removes, re-adds, and maybe', () => {
      const a = world.create({ pos: { x: 1 }, tag: { label: 'alpha' } });
      const b = world.create({ pos: { x: 2 } });
      world.flush();

      // Newly created unflushed entity
      const c = world.create({ pos: { x: 3 }, tag: { label: 'gamma' } });
      // Newly added component on an existing flushed entity
      b.tag = { label: 'beta' };
      // Pending removal on an existing flushed entity
      (a as { tag: unknown }).tag = null;

      expect(
        world.queryAll({ with: ['tag'] }).map(e => [e.id, e.tag.label])
      ).toEqual([
        [b.id, 'beta'],
        [c.id, 'gamma']
      ]);
      expect(
        world.queryAll({ with: ['pos'], without: ['tag'] }).map(e => e.id)
      ).toEqual([a.id]);

      // maybe includes newly added/created components and omits pending removed ones
      const withMaybe = world.queryAll({
        maybe: ['tag'],
        with: ['pos']
      });
      expect(withMaybe.map(e => [e.id, e.tag?.label])).toEqual([
        [a.id, undefined],
        [b.id, 'beta'],
        [c.id, 'gamma']
      ]);
      expect('tag' in withMaybe[0]!).toBe(false);

      // Querying an unflushed newly added component preserves exists === false
      expect(world.entityCache.get(c.id)?.pos?.exists).toBe(false);
      expect(world.entityCache.get(b.id)?.tag?.exists).toBe(false);

      // Re-adding a component after pending removal before flush
      addComponent(a, 'tag', { label: 'alpha-2' });
      expect(
        world.queryAll({ with: ['tag'] }).map(e => [e.id, e.tag.label])
      ).toEqual([
        [a.id, 'alpha-2'],
        [b.id, 'beta'],
        [c.id, 'gamma']
      ]);

      world.flush();
      expect(
        world.queryAll({ with: ['tag'] }).map(e => [e.id, e.tag.label])
      ).toEqual([
        [a.id, 'alpha-2'],
        [b.id, 'beta'],
        [c.id, 'gamma']
      ]);
    });

    test('applies pending removeComponent on an uncached world.get() entity', () => {
      const a = world.create({ pos: { x: 1 }, tag: { label: 'alpha' } });
      world.flush();
      world.entityCache.clear();

      const ref = world.get(a.id)!;
      removeComponent(ref, 'tag');

      expect(world.queryAll({ with: ['tag'] })).toEqual([]);
      expect(
        world.queryAll({ with: ['pos'], without: ['tag'] }).map(e => e.id)
      ).toEqual([a.id]);

      world.flush();
      expect(world.queryAll({ with: ['tag'] })).toEqual([]);
    });

    test('evaluates all predicate operators, nulls, implicit components, and typed columns on pending values', () => {
      const t1 = new Date('2026-01-01T00:00:00.000Z');
      const t2 = new Date('2026-06-01T00:00:00.000Z');
      const t3 = new Date('2026-12-01T00:00:00.000Z');

      const a = world.create({
        meta: { active: true, at: t1, tags: ['a'] },
        pos: { x: 10 },
        tag: { label: 'Hero', note: 'first', rank: 1 }
      });
      const b = world.create({
        meta: { active: false, at: t2, tags: ['b'] },
        pos: { x: 20 },
        tag: { label: 'Villain', rank: 2 }
      });
      world.flush();

      // Mutate without flushing
      a.pos.x = 30;
      a.tag.label = 'HEROINE';
      a.tag.note = undefined;
      a.meta.at = t3;
      a.meta.active = false;
      a.meta.tags = ['x', 'y'];

      const c = world.create({
        meta: { active: true, at: t1, tags: ['z'] },
        pos: { x: 15 },
        tag: { label: 'sidekick', note: 'new', rank: 3 }
      });

      const check = () => {
        // Comparisons & `in`
        expect(
          world
            .queryAll({ where: [['pos', 'x', '>', 15]], with: ['pos'] })
            .map(e => e.id)
        ).toEqual([a.id, b.id]);
        expect(
          world
            .queryAll({ where: [['pos', 'x', '<=', 20]], with: ['pos'] })
            .map(e => e.id)
        ).toEqual([b.id, c.id]);
        expect(
          world
            .queryAll({ where: [['pos', 'x', '!=', 20]], with: ['pos'] })
            .map(e => e.id)
        ).toEqual([a.id, c.id]);
        expect(
          world
            .queryAll({
              where: [['pos', 'x', 'in', [15, 30]]],
              with: ['pos']
            })
            .map(e => e.id)
        ).toEqual([a.id, c.id]);

        // Case-insensitive string
        expect(
          world
            .queryAll({ where: [['tag', 'label', 'heroine']], with: ['tag'] })
            .map(e => e.id)
        ).toEqual([a.id]);

        // Optional null matching
        expect(
          world
            .queryAll({ where: [['tag', 'note', null]], with: ['tag'] })
            .map(e => e.id)
        ).toEqual([a.id, b.id]);
        expect(
          world
            .queryAll({ where: [['tag', 'note', '!=', null]], with: ['tag'] })
            .map(e => e.id)
        ).toEqual([c.id]);

        // Implicit component from `where` (not listed in `with`)
        expect(
          world.queryAll({ where: [['pos', 'x', 30]] }).map(e => e.id)
        ).toEqual([a.id]);

        // Datetime, boolean, and array/json pending values
        expect(
          world
            .queryAll({
              orderBy: [['meta', 'at']],
              with: ['meta']
            })
            .map(e => e.id)
        ).toEqual([c.id, b.id, a.id]);
        expect(
          world
            .queryAll({
              where: [['meta', 'at', '>', t2.toISOString()]],
              with: ['meta']
            })
            .map(e => e.id)
        ).toEqual([a.id]);
        expect(
          world
            .queryAll({ where: [['meta', 'active', true]], with: ['meta'] })
            .map(e => e.id)
        ).toEqual([c.id]);
        expect(
          world
            .queryAll({
              where: [['meta', 'tags', ['x', 'y']]],
              with: ['meta']
            })
            .map(e => e.id)
        ).toEqual([a.id]);

        // Single-entity filter
        expect(
          world.query({
            entity: a,
            where: [['pos', 'x', 30]],
            with: ['pos']
          })?.id
        ).toBe(a.id);
        expect(
          world.query({
            entity: a,
            where: [['pos', 'x', 10]],
            with: ['pos']
          })
        ).toBeNull();
      };

      check();
      world.flush();
      check();
    });

    test('applies offset and limit after selection and ordering across query, queryAll, and queryIterator', () => {
      const e1 = world.create({ pos: { x: 10, y: 1 } });
      const e2 = world.create({ pos: { x: 20, y: 1 } });
      const e3 = world.create({ pos: { x: 30, y: 1 } });
      const e4 = world.create({ pos: { x: 40, y: 1 } });
      world.flush();

      // Reorder via pending writes, delete one, create another
      e1.pos.x = 50; // moves from 1st to last
      e4.pos.x = 5; // moves from last to 1st
      world.delete(e2); // removed from view
      const e5 = world.create({ pos: { x: 25, y: 1 } }); // inserted in middle

      // Expected ascending order: e4(5), e5(25), e3(30), e1(50)
      const expectedAsc = [e4.id, e5.id, e3.id, e1.id];

      const check = () => {
        expect(
          world
            .queryAll({ orderBy: [['pos', 'x']], with: ['pos'] })
            .map(e => e.id)
        ).toEqual(expectedAsc);

        // offset + limit on queryAll
        expect(
          world
            .queryAll({
              limit: 2,
              offset: 1,
              orderBy: [['pos', 'x']],
              with: ['pos']
            })
            .map(e => e.id)
        ).toEqual([e5.id, e3.id]);

        // limit: 0
        expect(
          world.queryAll({ limit: 0, orderBy: [['pos', 'x']], with: ['pos'] })
        ).toEqual([]);

        // offset past end
        expect(
          world.queryAll({ offset: 10, orderBy: [['pos', 'x']], with: ['pos'] })
        ).toEqual([]);

        // query (single) with and without offset
        expect(
          world.query({ orderBy: [['pos', 'x']], with: ['pos'] })?.id
        ).toBe(e4.id);
        expect(
          world.query({ offset: 2, orderBy: [['pos', 'x']], with: ['pos'] })?.id
        ).toBe(e3.id);
        expect(
          world.query({
            orderBy: [['pos', 'x', 'desc']],
            with: ['pos']
          })?.id
        ).toBe(e1.id);

        // queryIterator
        const iterIds: number[] = [];
        {
          using iter = world.queryIterator({
            limit: 2,
            offset: 1,
            orderBy: [['pos', 'x']],
            with: ['pos']
          });
          for (const e of iter) {
            iterIds.push(e.id);
          }
        }
        expect(iterIds).toEqual([e5.id, e3.id]);
      };

      check();
      world.flush();
      check();
    });

    test('preserves deterministic eid tie-breaking and non-selected orderBy components', () => {
      const e1 = world.create({ pos: { x: 1 }, tag: { label: 'a', rank: 10 } });
      const e2 = world.create({ pos: { x: 2 }, tag: { label: 'b', rank: 20 } });
      const e3 = world.create({ pos: { x: 3 }, tag: { label: 'c', rank: 30 } });
      world.flush();

      // Make e3 tie with e1 on pos.x, and give e2 a null rank
      e3.pos.x = 1;
      e2.tag.rank = undefined;

      const check = () => {
        // Tie on pos.x = 1 breaks by eid ascending (e1 before e3)
        expect(
          world
            .queryAll({ orderBy: [['pos', 'x']], with: ['pos'] })
            .map(e => e.id)
        ).toEqual([e1.id, e3.id, e2.id]);
        expect(
          world
            .queryAll({ orderBy: [['pos', 'x', 'desc']], with: ['pos'] })
            .map(e => e.id)
        ).toEqual([e2.id, e1.id, e3.id]);

        // orderBy on component NOT in `with` or `maybe`: null first in asc, last in desc
        const byRankAsc = world.queryAll({
          orderBy: [['tag', 'rank']],
          with: ['pos']
        });
        expect(byRankAsc.map(e => e.id)).toEqual([e2.id, e1.id, e3.id]);
        expect('tag' in byRankAsc[0]!).toBe(false);

        const byRankDesc = world.queryAll({
          orderBy: [['tag', 'rank', 'desc']],
          with: ['pos']
        });
        expect(byRankDesc.map(e => e.id)).toEqual([e3.id, e1.id, e2.id]);
      };

      check();
      world.flush();
      check();
    });

    test('restores query selection and ordering on ChangeScope discard and savepoint rollback', () => {
      const e1 = world.create({ pos: { x: 1 } });
      const e2 = world.create({ pos: { x: 2 } });
      world.flush();

      // ChangeScope discard
      const scope = world.openChanges();
      scope.run(() => {
        e1.pos.x = 10;
        world.create({ pos: { x: 5 } });
      });

      expect(
        world
          .queryAll({ orderBy: [['pos', 'x']], with: ['pos'] })
          .map(e => e.pos.x)
      ).toEqual([2, 5, 10]);

      scope.discard();

      expect(
        world
          .queryAll({ orderBy: [['pos', 'x']], with: ['pos'] })
          .map(e => e.pos.x)
      ).toEqual([1, 2]);
      expect(
        world.queryAll({ where: [['pos', 'x', 10]], with: ['pos'] })
      ).toEqual([]);

      // Savepoint rollback after both pending write and flush inside savepoint
      e1.pos.x = 3; // pending write BEFORE savepoint
      expect(
        world
          .queryAll({ orderBy: [['pos', 'x']], with: ['pos'] })
          .map(e => [e.id, e.pos.x])
      ).toEqual([
        [e2.id, 2],
        [e1.id, 3]
      ]);

      world.inSavepoint(
        'sp_pending',
        () => {
          e1.pos.x = 0;
          e2.pos.x = 99;
          world.create({ pos: { x: 50 } });
          expect(
            world
              .queryAll({ orderBy: [['pos', 'x']], with: ['pos'] })
              .map(e => e.pos.x)
          ).toEqual([0, 50, 99]);
          world.flush();
          expect(
            world
              .queryAll({ orderBy: [['pos', 'x']], with: ['pos'] })
              .map(e => e.pos.x)
          ).toEqual([0, 50, 99]);
        },
        { keep: false }
      );

      // Rolled back: e1's pre-savepoint pending write (3) is preserved, e2 is back to 2
      expect(
        world
          .queryAll({ orderBy: [['pos', 'x']], with: ['pos'] })
          .map(e => [e.id, e.pos.x])
      ).toEqual([
        [e2.id, 2],
        [e1.id, 3]
      ]);
      expect(
        world
          .queryAll({ where: [['pos', 'x', 3]], with: ['pos'] })
          .map(e => e.id)
      ).toEqual([e1.id]);

      world.flush();
      expect(
        world
          .queryAll({ orderBy: [['pos', 'x']], with: ['pos'] })
          .map(e => [e.id, e.pos.x])
      ).toEqual([
        [e2.id, 2],
        [e1.id, 3]
      ]);
    });

    test('dirty unrelated component does not disturb clean component queries', () => {
      const e1 = world.create({ meta: { active: true }, pos: { x: 2 } });
      const e2 = world.create({ meta: { active: true }, pos: { x: 1 } });
      world.flush();

      // Only `meta` is dirty; `pos` is completely clean
      e1.meta.active = false;
      expect(
        world
          .queryAll({ orderBy: [['pos', 'x']], with: ['pos'] })
          .map(e => [e.id, e.pos.x])
      ).toEqual([
        [e2.id, 1],
        [e1.id, 2]
      ]);
    });
  });
};
