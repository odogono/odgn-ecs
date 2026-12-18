import { describe, expect, test } from 'bun:test';

import { defineCapability, shape, type Report } from '@northtalk/ts';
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

import {
  RunBudgetError,
  createEcsTalk,
  location,
  toValue,
  type EcsTalk
} from '../index';

const stats = defineComponent({
  id: 'stats',
  schema: { gold: s.int().default(0) }
});

const T0 = 1_000_000n;

const emitCap = (t: EcsTalk) =>
  defineCapability('emit', {
    push: {
      args: [shape.text],
      cost: { fuel: 1 },
      fire: (_call, msg) => {
        t.broadcast(msg);
      },
      mode: 'fire-and-forget'
    }
  });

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
    expect(() =>
      talk.withBudget({ fuel: 9_007_199_254_740_992 }, () => {})
    ).toThrow(RangeError);
    expect(() => talk.withBudget({ hostSends: -1 }, () => {})).toThrow(
      RangeError
    );
    expect(() =>
      talk.withBudget({ hostSends: 9_007_199_254_740_992 }, () => {})
    ).toThrow(RangeError);
    expect(
      talk.withBudget(
        { fuel: 9_007_199_254_740_991, hostSends: 9_007_199_254_740_991 },
        () => 'ok'
      )
    ).toBe('ok');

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
    let goldBeforeRollback: number | undefined;
    begin(world.store);
    try {
      // Queue Delivery BEFORE entering withBudget to prove causal root discovery
      talk.deliverScript('mutator', 'spendAndLoop', [talk.handle(hero).value]);
      talk.withBudget({ fuel: 80, hostSends: 2 }, () => {
        talk.pump(T0);
      });
      commit(world.store);
    } catch (error) {
      // Preempted Segment savepoint must already be rolled back BEFORE outer rollback
      goldBeforeRollback = (
        get(world.store, hero, 'stats') as { gold: number } | undefined
      )?.gold;
      rollback(world.store);
      caught = error;
    }

    expect(caught).toBeInstanceOf(RunBudgetError);
    const err = caught as RunBudgetError;
    expect(err.reason).toBe('budget_fuel_exhausted');
    expect(err.fuelUsed).toBeLessThanOrEqual(120);
    expect(goldBeforeRollback).toBe(10);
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

  test('throwing onReport preserves RunBudgetError and unconditional stop latch', async () => {
    const world = await createWorld([location, stats]);
    const talk = createEcsTalk(world, {
      onReport: report => {
        if (report.kind === 'run end') {
          throw new Error('observer boom');
        }
      },
      worldAccess: 'none'
    });
    talk.loadScript(
      'faulty',
      `on boom
  put 1 / 0 into x
end boom

on ok
  return 1
end ok
`
    );

    let caught: unknown;
    begin(world.store);
    try {
      talk.deliverBatch(
        [
          { message: 'boom', script: 'faulty' },
          { message: 'ok', script: 'faulty' }
        ],
        T0,
        { budget: { fuel: 5000, hostSends: 5 } }
      );
      commit(world.store);
    } catch (error) {
      rollback(world.store);
      caught = error;
    }

    expect(caught).toBeInstanceOf(RunBudgetError);
    const err = caught as RunBudgetError;
    expect(err.reason).toBe('errored');
    expect(err.script).toBe('faulty');
    expect(err.messageName).toBe('boom');
    expect(talk.isStopped).toBe(true);

    closeStore(world.store);
  });

  test('re-entrant hostSends exhaustion reports up-to-date scriptsRan and fuelUsed', async () => {
    const world = await createWorld([location, stats]);

    const talk = createEcsTalk(world, {
      capabilities: [emitCap],
      worldAccess: 'none'
    });
    talk.loadScript(
      'starter',
      `on doubleKick
  tell emit to push "first"
  tell emit to push "second"
end doubleKick
`
    );

    let caught: unknown;
    begin(world.store);
    try {
      talk.deliverBatch([{ message: 'doubleKick', script: 'starter' }], T0, {
        budget: { fuel: 5000, hostSends: 2 }
      });
      commit(world.store);
    } catch (error) {
      rollback(world.store);
      caught = error;
    }

    expect(caught).toBeInstanceOf(RunBudgetError);
    const err = caught as RunBudgetError;
    expect(err.reason).toBe('budget_host_sends_exhausted');
    expect(err.scriptsRan).toContain('starter');
    expect(err.fuelUsed).toBeGreaterThan(0);
    expect(talk.isStopped).toBe(true);

    closeStore(world.store);
  });
});
