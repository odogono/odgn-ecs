import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, test } from 'bun:test';

import { portableBackend } from '../../__test__/support/backends';
import { DatabaseType, createDatabase } from '../../db';
import {
  armSystems,
  closeStore,
  column,
  component,
  createEntity,
  define,
  deleteEntity,
  get,
  openStore,
  put
} from '../../store';
import { sqliteBackend } from '../../store/sqlite';
import { createWorld } from '../../world';
import {
  cancelTimer,
  createEngine,
  instantUs,
  removeTimer,
  scheduleTimer,
  storedWorldTime,
  takeWaiting,
  timersOf,
  type EngineAdapter,
  type EngineOutcome,
  type EnginePending,
  type Step
} from '../index';

const openBackendStore = async (
  kind: 'portable' | 'sqlite',
  onCommit?: (commit: () => void) => void,
  path?: string
) => {
  const db = await createDatabase(
    path ? { path, type: DatabaseType.BUN } : { type: DatabaseType.BUN }
  );
  const inner = sqliteBackend(db);
  return kind === 'sqlite'
    ? openStore(inner)
    : openStore(portableBackend(inner, { onCommit }));
};

const makeFakeAdapter = () => {
  let outcome: EngineOutcome<string> = { kind: 'waiting' };
  let settle: ((o: EngineOutcome<string>) => void) | undefined;
  let nextId = 0;

  const adapter: EngineAdapter<string> = {
    abandon: () => {},
    decide: () => {
      throw new Error('unused');
    },
    decideService: () => {
      throw new Error('unused');
    },
    deliver: () => `d-${++nextId}`,
    outcome: async () => outcome,
    pumpUntilIdle: () => undefined,
    request: (): EnginePending<string> => {
      const settled = new Promise<EngineOutcome<string>>(resolve => {
        settle = resolve;
      });
      return { delivery: `r-${++nextId}`, settled };
    },
    requestService: () => {
      throw new Error('unused');
    },
    timerArgs: () => []
  };

  return {
    adapter,
    reply: (value: string) => {
      outcome = { kind: 'replied', value };
      settle?.(outcome);
    }
  };
};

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

for (const kind of ['sqlite', 'portable'] as const) {
  describe(`engine store contract (${kind})`, () => {
    test('skips a due timer cancelled or replaced earlier in the same advance', async () => {
      const store = await openBackendStore(kind);
      const a = createEntity(store);
      const b = createEntity(store);
      const ran: string[] = [];

      const engine = createEngine(store, undefined, {
        timers: {
          host: (step, timer) => {
            removeTimer(step.store, timer);
            ran.push(`${timer.name}:${timer.id}`);
            if (timer.name === 'first') {
              // Cancel `cancelled` outright
              cancelTimer(step.store, a, 'host', 'cancelled');
              // Replace `replaced` with an identical payload and due time;
              // monotonic timer IDs ensure the new row is not mistaken for the
              // pre-advance row.
              scheduleTimer(step.store, {
                at: instantUs(200),
                message: 'replaced',
                name: 'replaced',
                owner: a,
                script: 'host'
              });
              // Delete `b` so its due timer cascades away before it fires
              deleteEntity(step.store, b);
              // Schedule a brand-new already-due timer; it waits for the next advance
              scheduleTimer(step.store, {
                at: instantUs(150),
                message: 'late-arrival',
                name: 'late-arrival',
                owner: a,
                script: 'host'
              });
            }
          }
        }
      });

      scheduleTimer(store, {
        at: instantUs(100),
        message: 'first',
        name: 'first',
        owner: a,
        script: 'host'
      });
      scheduleTimer(store, {
        at: instantUs(200),
        message: 'cancelled',
        name: 'cancelled',
        owner: a,
        script: 'host'
      });
      scheduleTimer(store, {
        at: instantUs(200),
        message: 'replaced',
        name: 'replaced',
        owner: a,
        script: 'host'
      });
      scheduleTimer(store, {
        at: instantUs(250),
        message: 'doomed',
        name: 'doomed',
        owner: b,
        script: 'host'
      });

      await engine.advance(300);
      expect(ran.map(x => x.split(':')[0])).toEqual(['first']);

      // The replacement and the late-arrival survive for the next advance
      expect(timersOf(store, 'host').map(t => t.name)).toEqual([
        'replaced',
        'late-arrival'
      ]);

      await engine.advance(300);
      expect(ran.map(x => x.split(':')[0])).toEqual([
        'first',
        'late-arrival',
        'replaced'
      ]);
      expect(timersOf(store, 'host')).toEqual([]);
      closeStore(store);
    });

    test('World time rolls back on failed step({ at }) but persists on advance()', async () => {
      const store = await openBackendStore(kind);
      const owner = createEntity(store);
      const engine = createEngine(store, undefined, {
        timers: {
          host: () => {
            throw new Error('timer boom');
          }
        }
      });

      // Failed step with explicit `at` rolls back stored worldTime, but engine remembers it
      const failed = await engine.step(
        () => {
          throw new Error('step boom');
        },
        { at: 500 }
      );
      expect(failed.ok).toBe(false);
      expect(storedWorldTime(store)).toBe(0);
      expect(engine.worldTime).toBe(500);

      // Next step uses the remembered engine time
      const ok = await engine.step(step => step.now);
      expect(ok.ok).toBe(true);
      if (ok.ok) {
        expect(ok.output.result).toBe(500);
        expect(ok.output.world_time).toBe(500);
      }
      expect(storedWorldTime(store)).toBe(500);

      // advance(800) persists 800 even when a due timer Step fails
      scheduleTimer(store, {
        at: instantUs(700),
        message: 'fail',
        name: 'fail',
        owner,
        script: 'host'
      });
      await engine.advance(800);
      expect(storedWorldTime(store)).toBe(800);
      expect(engine.worldTime).toBe(800);
      closeStore(store);
    });

    test('pre-commit output error rolls back and continues; post-commit onStep error preserves commit', async () => {
      const store = await openBackendStore(kind);
      define(store, component('counter', [column({ name: 'n', type: 'int' })]));
      const eid = createEntity(store);
      put(store, eid, 'counter', { n: 0 });

      let failOutput = true;
      let failOnStep = false;
      const engine = createEngine(store, undefined, {
        onStep: result => {
          if (failOnStep && result.ok) {
            throw new Error('post-commit hook failed');
          }
        },
        output: () => {
          if (failOutput) {
            throw new Error('pre-commit output failed');
          }
          return 'ok';
        }
      });

      // Pre-commit output failure rolls back and leaves the engine running
      const r1 = await engine.step(step => {
        put(step.store, eid, 'counter', { n: 1 });
      });
      expect(r1.ok).toBe(false);
      expect(engine.isStopped).toBe(false);
      expect(get(store, eid, 'counter')).toEqual({ n: 0 });

      // Post-commit onStep failure propagates with the commit preserved
      failOutput = false;
      failOnStep = true;
      await expect(
        engine.step(step => {
          put(step.store, eid, 'counter', { n: 2 });
        })
      ).rejects.toThrow('post-commit hook failed');
      expect(engine.isStopped).toBe(false);
      expect(get(store, eid, 'counter')).toEqual({ n: 2 });

      closeStore(store);
    });

    test('failed continuation after consuming a committed Waiting input keeps the Waiting row and stops the engine', async () => {
      const store = await openBackendStore(kind);
      define(
        store,
        component('note', [column({ name: 'text', type: 'string' })])
      );
      const actor = createEntity(store);
      const fake = makeFakeAdapter();
      const engine = createEngine(store, fake.adapter);

      // Step 1: sends a request that waits -> commits Waiting row
      const r1 = await engine.step(async step => {
        await step.ask(
          { asks: 'request', message: 'ping', to: actor },
          { actor, input: 'hello' },
          () => {
            throw new Error('continuation boom');
          }
        );
      });
      expect(r1.ok).toBe(true);
      expect(engine.isStopped).toBe(false);

      // An ordinary Step failure while the Waiting input is still unanswered keeps the engine running
      const rFail = await engine.step(() => {
        throw new Error('unrelated step failure');
      });
      expect(rFail.ok).toBe(false);
      expect(engine.isStopped).toBe(false);

      // Step 2: Script replies and the continuation throws -> rolls back, retains Waiting row, stops engine
      await expect(
        engine.step(step => {
          put(step.store, actor, 'note', { text: 'should rollback' });
          fake.reply('pong');
        })
      ).rejects.toThrow('continuation boom');

      expect(engine.isStopped).toBe(true);
      expect(get(store, actor, 'note')).toBeUndefined();
      await expect(engine.step(() => {})).rejects.toThrow(/stopped/i);
      await expect(engine.advance(100)).rejects.toThrow(/stopped/i);

      // A fresh engine/restart sees the retained Waiting row as abandoned
      expect(takeWaiting(store)).toEqual([{ actor, input: 'hello' }]);
      closeStore(store);
    });
  });
}

describe('engine commit retries and stop semantics (ADR 0006)', () => {
  test('backend storage retry succeeds without repeating application code or output callback', async () => {
    let commitAttempts = 0;
    const store = await openBackendStore('portable', doCommit => {
      commitAttempts += 1;
      if (commitAttempts === 1) {
        // Simulate a backend-owned retry on transient storage failure
        try {
          throw new Error('transient SQLITE_BUSY');
        } catch {
          commitAttempts += 1;
          doCommit();
          return;
        }
      }
      doCommit();
    });

    define(store, component('counter', [column({ name: 'n', type: 'int' })]));
    const eid = createEntity(store);
    put(store, eid, 'counter', { n: 0 });

    let inputRuns = 0;
    let outputRuns = 0;
    let systemRuns = 0;
    const chime = {
      every: 100,
      name: 'chime',
      run: () => {
        systemRuns += 1;
      }
    };
    const engine = createEngine(store, undefined, {
      output: () => {
        outputRuns += 1;
        return 'out';
      },
      systems: [chime]
    });
    armSystems(store, [chime], 0);

    const r = await engine.step(step => {
      inputRuns += 1;
      put(step.store, eid, 'counter', { n: 7 });
    });
    expect(r.ok).toBe(true);
    expect(inputRuns).toBe(1);
    expect(outputRuns).toBe(1);
    expect(commitAttempts).toBe(2);
    expect(get(store, eid, 'counter')).toEqual({ n: 7 });

    // Also verify System step commits once with retry
    commitAttempts = 0;
    outputRuns = 0;
    await engine.advance(100);
    expect(systemRuns).toBe(1);
    expect(outputRuns).toBe(1);
    expect(commitAttempts).toBe(2);

    closeStore(store);
  });

  test('unrecoverable commit failure stops the engine and a fresh engine recovers from committed state', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'odgn-engine-recover-'));
    const path = join(dir, 'world.db');
    try {
      let failCommit = false;
      let commitAttempts = 0;
      const store = await openBackendStore(
        'portable',
        doCommit => {
          commitAttempts += 1;
          if (failCommit) {
            throw new Error('storage unavailable');
          }
          doCommit();
        },
        path
      );

      define(store, component('counter', [column({ name: 'n', type: 'int' })]));
      const eid = createEntity(store);
      put(store, eid, 'counter', { n: 1 });

      const seenOnStep: boolean[] = [];
      let inputRuns = 0;
      let outputRuns = 0;
      const engine = createEngine(store, undefined, {
        onStep: res => {
          seenOnStep.push(res.ok);
        },
        output: () => {
          outputRuns += 1;
          return 'out';
        }
      });

      failCommit = true;
      await expect(
        engine.step(step => {
          inputRuns += 1;
          put(step.store, eid, 'counter', { n: 99 });
        })
      ).rejects.toThrow('storage unavailable');

      expect(engine.isStopped).toBe(true);
      expect(inputRuns).toBe(1);
      expect(outputRuns).toBe(1);
      expect(commitAttempts).toBe(1);
      expect(seenOnStep).toEqual([]);

      await expect(engine.step(() => {})).rejects.toThrow(/stopped/i);
      await expect(engine.advance(100)).rejects.toThrow(/stopped/i);

      // Recovery: closing and reopening the World recovers from committed state
      closeStore(store);
      const recoveredStore = await openBackendStore('sqlite', undefined, path);
      expect(get(recoveredStore, eid, 'counter')).toEqual({ n: 1 });
      const fresh = createEngine(recoveredStore);
      const res = await fresh.step(step => {
        put(step.store, eid, 'counter', { n: 2 });
      });
      expect(res.ok).toBe(true);
      expect(get(recoveredStore, eid, 'counter')).toEqual({ n: 2 });
      closeStore(recoveredStore);
    } finally {
      rmSync(dir, { force: true, recursive: true });
    }
  });
});
