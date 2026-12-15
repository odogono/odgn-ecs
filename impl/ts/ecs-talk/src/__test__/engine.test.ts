// What corpus/steps can't say, adapted from OdgnEcsEngine's
// odgn_ecs_engine_test.exs and timers_test.exs.
import { describe, expect, test } from 'bun:test';

import { defineComponent, s } from '@odgn/ecs/component';
import { DatabaseType } from '@odgn/ecs/db';
import {
  createEngine,
  dueTimers,
  ensureTables,
  instantUs,
  scheduleTimer,
  takeWaiting,
  timersOwnedBy
} from '@odgn/ecs/engine';
import { deleteEntity } from '@odgn/ecs/store';
import { createWorld } from '@odgn/ecs/world';

import {
  createEcsTalk,
  location,
  scheduleScriptTimer,
  timerArgs,
  timerCapability,
  toValue
} from '../index';

const meta = defineComponent({
  id: 'meta',
  schema: { props: s.json().optional() }
});

const BELL = `on arm secs
  ask clock to now
  tell timer to schedule "bell", it + secs * 1 s, "ring", []
end arm

on disarm
  tell timer to cancel "bell"
end disarm

on ring
  show the target, "ding"
end ring

on slow
  wait 2 s
  return "done"
end slow`;

const setup = async () => {
  const world = await createWorld([location, meta], {
    type: DatabaseType.BUN
  });
  world.executeEDL(
    'atom bell {}\nentity tower: bell { meta { props: { id: "tower" } } }\nentity chapel: bell { meta { props: { id: "chapel" } } }'
  );
  world.flush();
  const { store } = world;
  ensureTables(store);
  const shown: [number, string][] = [];
  const talk = createEcsTalk(world, {
    capabilities: [timerCapability(store)],
    onShow: (eid, text) => shown.push([eid, text])
  });
  talk.loadAtomScript('bell', BELL);
  const names = world.getDefinitionNames();
  return {
    chapel: names.get('chapel')!,
    shown,
    store,
    talk,
    tower: names.get('tower')!
  };
};

describe('timers', () => {
  test('scheduleScriptTimer encodes NorthTalk Values for the core', async () => {
    const { store, tower } = await setup();
    scheduleScriptTimer(store, {
      args: [toValue('loud')],
      at: instantUs(1000),
      message: 'ring',
      name: 'bell',
      owner: tower,
      script: 'bell'
    });
    const [timer] = timersOwnedBy(store, tower);
    expect(timerArgs(timer!)[0]!.asText()).toBe('loud');
  });

  test('scopes timer names to the entity, though they share a Script', async () => {
    const { chapel, store, talk, tower } = await setup();
    const engine = createEngine(store, talk);
    await engine.step([
      { args: [toValue(5)], message: 'arm', to: tower },
      { args: [toValue(5)], message: 'arm', to: chapel }
    ]);
    expect(dueTimers(store, instantUs(5000)).length).toBe(2);
    expect(
      dueTimers(store, instantUs(5000))
        .map(t => t.owner)
        .sort()
    ).toEqual([tower, chapel].sort());
  });

  test('replaces a timer of the same name, and cancels one', async () => {
    const { store, talk, tower } = await setup();
    const engine = createEngine(store, talk);
    await engine.step([{ args: [toValue(5)], message: 'arm', to: tower }]);
    await engine.step([{ args: [toValue(9)], message: 'arm', to: tower }]);
    expect(timersOwnedBy(store, tower).map(t => t.at)).toEqual([
      instantUs(9000)
    ]);
    await engine.step([{ message: 'disarm', to: tower }]);
    expect(timersOwnedBy(store, tower)).toEqual([]);
  });

  test('goes with the entity it belongs to', async () => {
    const { store, talk, tower } = await setup();
    scheduleTimer(store, {
      at: 1,
      message: 'ring',
      name: 'x',
      owner: tower,
      script: 'host'
    });
    deleteEntity(store, tower);
    expect(timersOwnedBy(store, tower)).toEqual([]);
    expect(talk).toBeDefined();
  });
});

describe('Waiting inputs', () => {
  test('a restart takes those left waiting', async () => {
    const { store, talk, tower } = await setup();
    const engine = createEngine(store, talk);
    const result = await engine.step(step =>
      step.ask(
        { asks: 'request', message: 'slow', to: tower },
        { actor: 7, input: 'x' },
        () => 'answered'
      )
    );
    expect(result.ok && result.output.result).toBe('waiting');
    expect(takeWaiting(store)).toEqual([{ actor: 7, input: 'x' }]);
    expect(takeWaiting(store)).toEqual([]);
  });

  test('a Service Script can only be asked', async () => {
    const { store, talk } = await setup();
    const engine = createEngine(store, talk);
    const result = await engine.step([
      { message: 'x', to: { service: 'nobody' } }
    ]);
    expect(result.ok).toBe(false);
  });
});
