import { expect, test } from 'bun:test';

import { armSystems } from '../../store';
import { createWorld } from '../../world';
import {
  createEngine,
  instantUs,
  removeTimer,
  scheduleTimer,
  storedWorldTime,
  timersOf,
  type Step
} from '../index';

test("gives the Host's own timers to its handler", async () => {
  const world = await createWorld('entity tower {}', { path: ':memory:' });
  const { store } = world;
  const tower = world.getDefinitionNames().get('tower')!;
  const ran: [string, number][] = [];
  const engine = createEngine(store, undefined, {
    timers: {
      host: (step: Step, timer) => {
        removeTimer(step.store, timer);
        ran.push([timer.name, step.now]);
      }
    }
  });
  for (const [name, ms] of [
    ['late', 900],
    ['early', 800]
  ] as const) {
    scheduleTimer(store, {
      at: instantUs(ms),
      message: name,
      name,
      owner: tower,
      script: 'host'
    });
  }
  expect(engine.nextDeadline()).toBe(800);
  await engine.advance(1000);
  expect(ran).toEqual([
    ['early', 1000],
    ['late', 1000]
  ]);
  expect(timersOf(store, 'host')).toEqual([]);
  expect(storedWorldTime(store)).toBe(1000);
  await world.close();
});

test('a Script timer survives a Step without an adapter', async () => {
  const world = await createWorld('entity bell {}', { path: ':memory:' });
  const { store } = world;
  const owner = world.getDefinitionNames().get('bell')!;
  const errors: unknown[] = [];
  const engine = createEngine(store, undefined, {
    onStep: result => {
      if (!result.ok) {
        errors.push(result.error);
      }
    }
  });
  scheduleTimer(store, {
    at: instantUs(1),
    message: 'ring',
    name: 'ring',
    owner,
    script: 'bell'
  });
  await engine.advance(1);
  expect(errors).toEqual([new Error('Delivery requires an adapter')]);
  expect(timersOf(store, 'bell')).toMatchObject([{ args: '[]', owner }]);
  await world.close();
});

test('runs a System with the Step as its context', async () => {
  const world = await createWorld([], { path: ':memory:' });
  const { store } = world;
  const seen: number[] = [];
  const chime = {
    every: 1000,
    name: 'chime',
    run: (_eids: unknown, step: Step) => {
      seen.push(step.now);
    }
  };
  const engine = createEngine(store, undefined, { systems: [chime] });
  armSystems(store, [chime], 0);
  await engine.advance(1000);
  expect(seen).toEqual([1000]);
  expect(engine.nextDeadline()).toBe(2000);
  await world.close();
});
