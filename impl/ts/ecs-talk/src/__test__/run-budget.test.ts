import { describe, expect, test } from 'bun:test';

import type { Report } from '@northtalk/ts';
import { defineComponent, s } from '@odgn/ecs/component';
import {
  begin,
  closeStore,
  commit,
  createEntity,
  get,
  put,
  rollback
} from '@odgn/ecs/store';
import { createWorld } from '@odgn/ecs/world';

import { RunBudgetError, createEcsTalk, location, toValue } from '../index';

const stats = defineComponent({
  id: 'stats',
  schema: { gold: s.int().default(0) }
});

const T0 = 1_000_000n;

describe('shared Run budgets (Stage 3)', () => {
  test('withBudget shares one fuel and hostSends budget across multiple deliveries and rejects invalid limits', async () => {
    const world = await createWorld([location, stats]);
    const talk = createEcsTalk(world, { worldAccess: 'none' });
    talk.loadScript(
      'worker',
      `on work
  put 0 into i
  repeat 10 times
    put i + 1 into i
  end repeat
end work
`
    );

    expect(() => talk.withBudget({ fuel: 0 }, () => {})).toThrow(RangeError);
    expect(() => talk.withBudget({ fuel: -5 }, () => {})).toThrow(RangeError);
    expect(() => talk.withBudget({ hostSends: -1 }, () => {})).toThrow(
      RangeError
    );

    // Two sends inside one withBudget({ hostSends: 2 }) succeed; a third fails
    let caught: unknown;
    begin(world.store);
    try {
      talk.withBudget({ fuel: 5000, hostSends: 2 }, () => {
        talk.deliverScript('worker', 'work');
        talk.pumpUntilIdle(T0);
        talk.deliverScript('worker', 'work');
        talk.pumpUntilIdle(T0);
        talk.deliverScript('worker', 'work');
      });
      commit(world.store);
    } catch (error) {
      rollback(world.store);
      caught = error;
    }

    expect(caught).toBeInstanceOf(RunBudgetError);
    const err = caught as RunBudgetError;
    expect(err.reason).toBe('budget_host_sends_exhausted');
    expect(err.recentSends).toEqual([
      'script:worker:work',
      'script:worker:work'
    ]);
    expect(err.scriptsRan).toEqual(['worker']);
    expect(err.fuelUsed).toBeGreaterThan(0);
    expect(talk.isStopped).toBe(true);

    closeStore(world.store);
  });

  test('preempted Segment inside an outer Store transaction unwinds with zero effect failure reports', async () => {
    const world = await createWorld([location, stats]);
    const hero = createEntity(world.store);
    put(world.store, hero, 'stats', { gold: 10 });

    const reports: Report[] = [];
    const talk = createEcsTalk(world, {
      onReport: report => reports.push(report)
    });
    talk.loadScript(
      'mutator',
      `on spendAndLoop who
  ask world to change who, "stats", {gold: 999}
  repeat forever
  end repeat
end spendAndLoop
`
    );

    let caught: unknown;
    begin(world.store);
    try {
      talk.deliverBatch(
        [
          {
            args: [talk.handle(hero).value],
            message: 'spendAndLoop',
            script: 'mutator'
          }
        ],
        T0,
        { budget: { fuel: 80, hostSends: 2 } }
      );
      commit(world.store);
    } catch (error) {
      rollback(world.store);
      caught = error;
    }

    expect(caught).toBeInstanceOf(RunBudgetError);
    const err = caught as RunBudgetError;
    expect(err.reason).toBe('budget_fuel_exhausted');
    expect(err.fuelUsed).toBeLessThanOrEqual(120);
    expect(err.recentSends).toEqual(['script:mutator:spendAndLoop']);
    expect(get(world.store, hero, 'stats')).toEqual({ gold: 10 });
    expect(reports.some(r => r.kind === 'effect failure')).toBe(false);
    expect(talk.isStopped).toBe(true);

    // Further sends and saves are refused after latching stopped
    expect(() => talk.deliver(hero, 'spendAndLoop', [toValue(1)])).toThrow(
      /stopped/i
    );
    expect(() => talk.save()).toThrow(/stopped/i);

    closeStore(world.store);
  });
});
