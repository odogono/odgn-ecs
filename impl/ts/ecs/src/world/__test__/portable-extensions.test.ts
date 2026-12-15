import { describe, expect, test } from 'bun:test';

import { backends } from '../../__test__/support/backends';
import { defineComponent, s } from '../../component';
import { createEngine, storedWorldTime } from '../../engine';
import {
  eventComponent,
  getAllEvents,
  getEvents,
  runEvents,
  scheduleEvent
} from '../../events';
import { createFrameLoop } from '../../loop';
import { frameTime, get as getFromStore } from '../../store';
import { createWorld } from '../index';

const pos = defineComponent({
  id: 'pos',
  schema: {
    x: s.float().default(0),
    y: s.float().default(0)
  }
});

const tag = defineComponent({
  id: 'tag',
  schema: { label: s.string().default('') }
});

for (const backend of backends) {
  describe(`World extensions on ${backend.name} backend`, () => {
    test('restores pending proxy writes and deletions on rollback even after flush(), preserving proxy identity and open Change Scopes', async () => {
      const world = await createWorld([pos, tag], await backend.worldOptions());

      // Committed clean entity
      const clean = world.create({ pos: { x: 1, y: 2 } });
      // Prior dirty entity (unflushed before savepoint)
      const priorDirty = world.create({ pos: { x: 10, y: 20 } });
      // Open Change Scope holding another entity
      const scoped = world.create({ pos: { x: 100, y: 200 } });
      world.flush();

      // Make priorDirty dirty and hold scoped in an open Change Scope
      priorDirty.pos.x = 11;
      const scope = world.openChanges();
      scope.run(() => {
        scoped.pos.x = 101;
      });

      const cleanPosProxy = clean.pos;
      const priorPosProxy = priorDirty.pos;

      expect(() =>
        world.inSavepoint('outer', () => {
          // Mutate clean entity, mutate priorDirty, create a new entity, advance time, then FLUSH!
          clean.pos.x = 999;
          clean.tag = { label: 'temp' };
          priorDirty.pos.x = 777;
          world.create({ pos: { x: 50, y: 60 } });
          world.advanceTime(25.5);
          world.flush();

          // Even delete the clean entity after mutating & flushing
          world.delete(clean);
          world.flush();

          throw new Error('rollback everything');
        })
      ).toThrow('rollback everything');

      // Time rolled back in both memory and Store
      expect(world.time).toBe(0);
      expect(frameTime(world.store)).toBe(0);

      // Clean entity restored in Store and proxy identity preserved
      expect(world.get(clean.id)).not.toBeNull();
      expect(cleanPosProxy.x).toBe(1);
      expect(cleanPosProxy.y).toBe(2);
      expect(getFromStore(world.store, clean.id, 'pos')).toEqual({
        x: 1,
        y: 2
      });
      expect(getFromStore(world.store, clean.id, 'tag')).toBeUndefined();

      // Prior dirty entity still has its pre-savepoint pending write (11), not 777 and not flushed
      expect(priorPosProxy.x).toBe(11);
      expect(world.dirtyEntities.get(priorDirty.id)?.has('pos')).toBe(true);
      expect(getFromStore(world.store, priorDirty.id, 'pos')).toEqual({
        x: 10,
        y: 20
      });

      // Open Change Scope is still intact
      expect(scope.isOpen).toBe(true);
      expect(scoped.pos.x).toBe(101);
      scope.commit();

      world.flush();
      expect(getFromStore(world.store, priorDirty.id, 'pos')).toEqual({
        x: 11,
        y: 20
      });
      expect(getFromStore(world.store, scoped.id, 'pos')).toEqual({
        x: 101,
        y: 200
      });

      await world.close();
    });

    test('engine.step rollback restores World pending proxy writes, defs, and Frame time via Store tx hooks', async () => {
      const world = await createWorld([pos], await backend.worldOptions());
      const e = world.create({ pos: { x: 5, y: 6 } });
      world.flush();

      const engine = createEngine(world.store);
      const res = await engine.step(() => {
        e.pos.x = 55;
        world.advanceTime(12.25);
        world.flush();
        throw new Error('step failed');
      });

      expect(res.ok).toBe(false);
      expect(e.pos.x).toBe(5);
      expect(world.time).toBe(0);
      expect(frameTime(world.store)).toBe(0);
      expect(getFromStore(world.store, e.id, 'pos')).toEqual({ x: 5, y: 6 });

      await world.close();
    });

    test('createFrameLoop commits atomically, rolls back clock/schedule/events/writes on failure, and stays separate from engine World time', async () => {
      const world = await createWorld(
        [pos, eventComponent],
        await backend.worldOptions()
      );
      const e = world.create({ pos: { x: 0, y: 0 } });
      scheduleEvent(world, 'ping', { n: 1 }, 10);
      world.flush();

      const engine = createEngine(world.store);
      await engine.step(() => {}, { at: 500 });
      expect(storedWorldTime(world.store)).toBe(500);
      expect(world.time).toBe(0);

      let failSecondSystem = false;
      let periodicRuns = 0;
      const seenEvents: number[] = [];

      const loop = createFrameLoop(
        world,
        [
          {
            every: 20,
            name: 'periodic',
            run: w => {
              periodicRuns += 1;
              const q = w.query({ with: ['pos'] });
              if (q) {
                q.pos.y += 1;
              }
            }
          },
          {
            name: 'move-and-events',
            run: w => {
              const q = w.query({ with: ['pos'] });
              if (q) {
                q.pos.x += 10;
              }
              runEvents(
                w,
                'ping',
                ({ payload }) => {
                  seenEvents.push((payload as { n: number }).n);
                },
                { flush: false }
              );
              if (failSecondSystem) {
                throw new Error('frame boom');
              }
            }
          }
        ],
        { frameMs: 10.5 }
      );

      // Frame 1 (t = 10.5): commits clock, event consumption, proxy write
      loop.frame();
      expect(world.time).toBe(10.5);
      expect(frameTime(world.store)).toBe(10.5);
      expect(storedWorldTime(world.store)).toBe(500);
      expect(e.pos.x).toBe(10);
      expect(seenEvents).toEqual([1]);
      expect(getAllEvents(world, '*')).toEqual([]);
      expect(periodicRuns).toBe(0);

      // Schedule another event and advance to Frame 2 (t = 21.0)
      scheduleEvent(world, 'ping', { n: 2 }, 20);
      world.flush();

      // Force failure on Frame 3 (t = 31.5) when periodic (every: 20) would fire!
      loop.frame(); // t = 21.0
      expect(world.time).toBe(21);
      expect(periodicRuns).toBe(0); // armed at 10.5, next due at 30.5

      scheduleEvent(world, 'ping', { n: 3 }, 30);
      world.flush();
      failSecondSystem = true;
      expect(() => loop.frame()).toThrow('frame boom');

      // Frame 3 rolled back completely: clock, proxy, event, AND periodic schedule!
      expect(world.time).toBe(21);
      expect(frameTime(world.store)).toBe(21);
      expect(e.pos.x).toBe(20);
      expect(e.pos.y).toBe(0);
      expect(getAllEvents(world, 'ping')).toHaveLength(1);

      // Next Frame succeeds and periodic fires because its lastRun was restored
      failSecondSystem = false;
      periodicRuns = 0;
      loop.frame();
      expect(world.time).toBe(31.5);
      expect(periodicRuns).toBe(1);
      expect(e.pos.y).toBe(1);
      expect(getAllEvents(world, 'ping')).toEqual([]);
      expect(storedWorldTime(world.store)).toBe(500);

      await world.close();
    });

    test('Events support exact, list, wildcard, due filtering, and pending deletion without raw SQL', async () => {
      const world = await createWorld(
        [eventComponent],
        await backend.worldOptions()
      );
      world.setTime(10);
      scheduleEvent(world, 'enemy-spawn', { n: 1 }, 5);
      scheduleEvent(world, 'enemy-die', { n: 2 }, 8);
      scheduleEvent(world, 'boss1', { n: 3 }, 10);
      scheduleEvent(world, 'boss12', { n: 4 }, 15);
      world.flush();

      // Empty type list matches nothing
      expect(getEvents(world, [])).toEqual([]);
      expect(getAllEvents(world, [])).toEqual([]);

      // Exact single and list match
      expect(getEvents(world, 'boss1').map(e => e.type)).toEqual(['boss1']);
      expect(
        getEvents(world, ['enemy-spawn', 'boss1']).map(e => e.type)
      ).toEqual(['enemy-spawn', 'boss1']);

      // Wildcards (* and ?) and catch-all (* / %)
      expect(getEvents(world, 'enemy-*').map(e => e.type)).toEqual([
        'enemy-spawn',
        'enemy-die'
      ]);
      expect(getAllEvents(world, 'boss?').map(e => e.type)).toEqual(['boss1']);
      expect(getAllEvents(world, '*').map(e => e.type)).toEqual([
        'enemy-spawn',
        'enemy-die',
        'boss1',
        'boss12'
      ]);

      // Pending deletion visibility before flush
      const ran: string[] = [];
      runEvents(
        world,
        'enemy-*',
        ({ type }) => {
          ran.push(type);
        },
        { flush: false }
      );
      expect(ran).toEqual(['enemy-spawn', 'enemy-die']);
      expect(getEvents(world, 'enemy-*')).toEqual([]);
      world.flush();
      expect(getAllEvents(world, 'enemy-*')).toEqual([]);

      await world.close();
    });

    test('loadFromJSON imports both shapes through the Store, preserving explicit IDs/gaps and rolling back on error', async () => {
      const world = await createWorld([pos, tag], await backend.worldOptions());

      // Entities shape with explicit IDs and gaps
      world.loadFromJSON([
        { id: 3, pos: { x: 3, y: 4 }, tag: { label: 'three' } },
        { id: 10, pos: { x: 10, y: 20 } }
      ]);
      expect(world.get(1)).toBeNull();
      expect(getFromStore(world.store, 3, 'pos')).toEqual({ x: 3, y: 4 });
      expect(getFromStore(world.store, 3, 'tag')).toEqual({ label: 'three' });
      expect(getFromStore(world.store, 10, 'pos')).toEqual({ x: 10, y: 20 });

      // Components shape with explicit IDs
      world.loadFromJSON([{ eid: 25, label: 'twenty-five', type: 'tag' }], {
        asComponents: true
      });
      expect(getFromStore(world.store, 25, 'tag')).toEqual({
        label: 'twenty-five'
      });

      // Invalid entry midway rolls back the whole import
      expect(() =>
        world.loadFromJSON([{ id: 40, pos: { x: 40, y: 40 } }, { bad: true }])
      ).toThrow(/Invalid entity format/);
      expect(world.get(40)).toBeNull();

      await world.close();
    });
  });
}
