import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { portableBackend } from '#ecs-test-support/backends';
import { beforeEach, describe, expect, test } from 'bun:test';

import {
  cancelTimer,
  createEngine,
  instantUs,
  putWorldTime,
  removeTimer,
  scheduleTimer,
  storedWorldTime,
  takeWaiting,
  timersOf,
  type EngineAdapter,
  type EngineOutcome,
  type EnginePending,
  type Step
} from '@odgn/ecs/engine';
import {
  MAX_TIMER_AT,
  MAX_WORLD_TIME,
  MIN_TIMER_AT
} from '@odgn/ecs/experimental/store';
import { inspectClocks } from '@odgn/ecs/inspect';
import {
  armSystems,
  begin,
  closeStore,
  column,
  component,
  createEntity,
  define,
  deleteEntity,
  frameTime,
  get,
  openStore,
  put,
  rollback,
  setFrameTime
} from '@odgn/ecs/store';
import { createWorld } from '@odgn/ecs/world';

import {
  DatabaseType,
  createDatabase,
  registerSqliteBackend,
  sqliteBackend,
  sqliteDb
} from '../index';

beforeEach(() => {
  registerSqliteBackend();
});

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
  const outcomes = new Map<string, EngineOutcome<string>>();
  const settlers = new Map<string, (o: EngineOutcome<string>) => void>();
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
    outcome: async pending =>
      outcomes.get(pending.delivery) ?? { kind: 'waiting' },
    pumpUntilIdle: () => undefined,
    request: (_eid, message): EnginePending<string> => {
      const delivery = `${message}-${++nextId}`;
      outcomes.set(delivery, { kind: 'waiting' });
      const settled = new Promise<EngineOutcome<string>>(resolve => {
        settlers.set(delivery, resolve);
      });
      return { delivery, settled };
    },
    requestService: () => {
      throw new Error('unused');
    },
    timerArgs: () => []
  };

  return {
    adapter,
    reply: (value: string, delivery?: string) => {
      const target =
        delivery ??
        [...outcomes.entries()].find(([, o]) => o.kind === 'waiting')?.[0];
      if (!target) {
        return;
      }
      const outcome: EngineOutcome<string> = { kind: 'replied', value };
      outcomes.set(target, outcome);
      settlers.get(target)?.(outcome);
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

    test('persists Waiting inputs created by continuations before commit', async () => {
      const store = await openBackendStore(kind);
      const actor = createEntity(store);
      const fake = makeFakeAdapter();
      const engine = createEngine(store, fake.adapter);

      // Step 1: ask A, which waits -> committed
      const r1 = await engine.step(async step => {
        await step.ask(
          { asks: 'request', message: 'a', to: actor },
          { actor, input: 'wait-a' },
          async s => {
            // A's continuation asks B, which waits
            await s.ask(
              { asks: 'request', message: 'b', to: actor },
              { actor, input: 'wait-b' },
              () => {
                throw new Error('b continuation boom');
              }
            );
          }
        );
      });
      expect(r1.ok).toBe(true);

      // Step 2: A replies; continuation asks B -> B must be persisted before commit
      const r2 = await engine.step(() => {
        fake.reply('from-a');
      });
      expect(r2.ok).toBe(true);
      expect(engine.isStopped).toBe(false);

      // Step 3: B replies and its continuation throws -> engine stops and B's row stays
      await expect(
        engine.step(() => {
          fake.reply('from-b');
        })
      ).rejects.toThrow('b continuation boom');

      expect(engine.isStopped).toBe(true);
      expect(takeWaiting(store)).toEqual([{ actor, input: 'wait-b' }]);
      closeStore(store);
    });
  });
}

describe('engine store edge cases and commit semantics (ADR 0006)', () => {
  test('reopening seeds allocation from the largest surviving Entity ID before any deletion', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'odgn-entity-reopen-'));
    const path = join(dir, 'world.db');
    try {
      const first = await openBackendStore('sqlite', undefined, path);
      const kept = createEntity(first);
      const deleted = createEntity(first);
      deleteEntity(first, deleted);
      closeStore(first);
      const reopened = await openBackendStore('sqlite', undefined, path);
      deleteEntity(reopened, kept);
      expect(createEntity(reopened)).toBe(deleted);
      closeStore(reopened);
    } finally {
      rmSync(dir, { force: true, recursive: true });
    }
  });

  test('seeds the timer ID counter on reopen so cancelling B and scheduling C never reuses B id', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'odgn-engine-timer-reopen-'));
    const path = join(dir, 'world.db');
    try {
      const s1 = await openBackendStore('sqlite', undefined, path);
      const owner = createEntity(s1);
      scheduleTimer(s1, {
        at: instantUs(100),
        message: 'a',
        name: 'a',
        owner,
        script: 'host'
      });
      scheduleTimer(s1, {
        at: instantUs(200),
        message: 'b',
        name: 'b',
        owner,
        script: 'host'
      });
      closeStore(s1);

      const s2 = await openBackendStore('sqlite', undefined, path);
      const ran: string[] = [];
      const engine = createEngine(s2, undefined, {
        timers: {
          host: (step, timer) => {
            ran.push(timer.name);
            if (timer.name === 'a') {
              cancelTimer(step.store, owner, 'host', 'b');
              scheduleTimer(step.store, {
                at: instantUs(500),
                message: 'c',
                name: 'c',
                owner,
                script: 'host'
              });
            }
            removeTimer(step.store, timer);
          }
        }
      });

      await engine.advance(300);
      expect(ran).toEqual(['a']);
      const remaining = timersOf(s2, 'host');
      expect(remaining).toHaveLength(1);
      expect(remaining[0]!.name).toBe('c');
      expect(remaining[0]!.id).toBe(3);

      await engine.advance(600);
      expect(ran).toEqual(['a', 'c']);
      expect(timersOf(s2, 'host')).toEqual([]);
      closeStore(s2);
    } finally {
      rmSync(dir, { force: true, recursive: true });
    }
  });

  test('rolls back transaction if Step setup setWorldTime throws', async () => {
    let failFirst = true;
    const db = await createDatabase({ type: DatabaseType.BUN });
    const store = openStore(
      portableBackend(sqliteBackend(db), {
        onSetWorldTime: (ms, set) => {
          if (failFirst) {
            failFirst = false;
            throw new Error('setup setWorldTime failed');
          }
          set(ms);
        }
      })
    );
    const engine = createEngine(store);

    const r1 = await engine.step(() => 'first');
    expect(r1.ok).toBe(false);
    expect(engine.isStopped).toBe(false);

    const r2 = await engine.step(() => 'second');
    expect(r2.ok).toBe(true);
    closeStore(store);
  });

  test('marks engine stopped even if post-rollback cleanup throws after consumed reply', async () => {
    let failNextTake = false;
    const db = await createDatabase({ type: DatabaseType.BUN });
    const store = openStore(
      portableBackend(sqliteBackend(db), {
        onTakeChanges: take => {
          if (failNextTake) {
            failNextTake = false;
            throw new Error('cleanup takeChanges failed');
          }
          return take();
        }
      })
    );
    const actor = createEntity(store);
    const fake = makeFakeAdapter();
    const engine = createEngine(store, fake.adapter);

    await engine.step(async step => {
      await step.ask(
        { asks: 'request', message: 'ping', to: actor },
        { actor, input: 'hello' },
        () => {
          failNextTake = true;
          throw new Error('continuation boom');
        }
      );
    });

    await expect(
      engine.step(() => {
        fake.reply('pong');
      })
    ).rejects.toThrow('cleanup takeChanges failed');

    expect(engine.isStopped).toBe(true);
    await expect(engine.step(() => {})).rejects.toThrow(/stopped/i);
    closeStore(store);
  });
  test('backend storage retry succeeds without repeating application code or output callback', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'odgn-engine-retry-'));
    const path = join(dir, 'world.db');
    let blocker: Awaited<ReturnType<typeof createDatabase>> | undefined;
    try {
      const db = await createDatabase({ path, type: DatabaseType.BUN });
      blocker = await createDatabase({ path, type: DatabaseType.BUN });
      const inner = sqliteBackend(db);
      // Rollback journal mode (set after sqliteBackend's applyJournalMode)
      // allows a second connection's SHARED read lock to cause a genuine
      // SQLITE_BUSY on COMMIT while leaving the staged transaction open.
      db.exec('PRAGMA journal_mode = DELETE');
      db.exec('PRAGMA busy_timeout = 0');
      blocker.exec('PRAGMA busy_timeout = 0');

      let holdLock = false;
      let commitAttempts = 0;
      let busyErrors = 0;
      const store = openStore(
        portableBackend(inner, {
          onCommit: doCommit => {
            if (holdLock) {
              blocker!.exec('BEGIN');
              blocker!.exec('SELECT count(*) FROM entities');
            }
            for (let attempt = 0; attempt < 2; attempt++) {
              commitAttempts += 1;
              try {
                doCommit();
                return;
              } catch {
                busyErrors += 1;
                if (holdLock) {
                  blocker!.exec('ROLLBACK');
                  holdLock = false;
                } else {
                  throw new Error('unexpected commit failure');
                }
              }
            }
          }
        })
      );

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

      holdLock = true;
      const r = await engine.step(step => {
        inputRuns += 1;
        put(step.store, eid, 'counter', { n: 7 });
      });
      expect(r.ok).toBe(true);
      expect(inputRuns).toBe(1);
      expect(outputRuns).toBe(1);
      expect(busyErrors).toBe(1);
      expect(commitAttempts).toBe(2);
      expect(get(store, eid, 'counter')).toEqual({ n: 7 });

      // Also verify System step commits once with a real retry
      commitAttempts = 0;
      busyErrors = 0;
      outputRuns = 0;
      holdLock = true;
      await engine.advance(100);
      expect(systemRuns).toBe(1);
      expect(outputRuns).toBe(1);
      expect(busyErrors).toBe(1);
      expect(commitAttempts).toBe(2);

      closeStore(store);
    } finally {
      blocker?.close();
      rmSync(dir, { force: true, recursive: true });
    }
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

  test('refuses invalid World times and timer instants before writing or creating engine tables', async () => {
    const store = await openBackendStore('sqlite');
    const db = sqliteDb(store);
    const hasEngineTables = () =>
      (
        db.query(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'ecs_engine_%'"
        ) as { name: string }[]
      ).length > 0;

    const owner = createEntity(store);
    const invalidTimes: unknown[] = [
      -1,
      1.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      MAX_WORLD_TIME + 1,
      Number.MAX_SAFE_INTEGER
    ];

    for (const bad of invalidTimes) {
      expect(() => putWorldTime(store, bad as number)).toThrow(TypeError);
      expect(() => store.backend.engine.setWorldTime(bad as number)).toThrow(
        TypeError
      );
      expect(() =>
        createEngine(store, undefined, { worldTime: bad as number })
      ).toThrow(TypeError);
    }
    expect(() =>
      scheduleTimer(store, {
        at: MAX_TIMER_AT + 1,
        message: 'ring',
        name: 'late',
        owner,
        script: 'host'
      })
    ).toThrow(TypeError);
    expect(() =>
      scheduleTimer(store, {
        at: MIN_TIMER_AT - 1,
        message: 'ring',
        name: 'early',
        owner,
        script: 'host'
      })
    ).toThrow(TypeError);
    expect(hasEngineTables()).toBe(false);

    // Valid write inside a transaction, refused write leaves transaction intact, rollback restores prior value
    const engine = createEngine(store);
    await engine.advance(500);
    begin(store);
    putWorldTime(store, 900);
    expect(() => putWorldTime(store, 1.5)).toThrow(TypeError);
    expect(storedWorldTime(store)).toBe(900);
    rollback(store);
    expect(storedWorldTime(store)).toBe(500);

    // Frame time in ecs_meta stays fractional
    setFrameTime(store, 16.25);
    expect(frameTime(store)).toBe(16.25);

    closeStore(store);
  });

  test('refuses an existing SQLite file that holds a fractional or invalid World time', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'odgn-ecs-bad-wt-'));
    try {
      for (const raw of ['1.5', 'NaN', '-1', String(MAX_WORLD_TIME + 1)]) {
        const path = join(dir, `bad-${raw.replaceAll(/[^\da-z]/gi, '_')}.db`);
        const s1 = await openBackendStore('sqlite', undefined, path);
        createEngine(s1);
        sqliteDb(s1).exec(
          "INSERT INTO ecs_engine_meta (key, value) VALUES ('world_time', ?1) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
          [raw]
        );
        closeStore(s1);

        // Opening the World succeeds; reading World time, starting the engine or inspecting clocks refuses
        const s2 = await openBackendStore('sqlite', undefined, path);
        expect(() => storedWorldTime(s2)).toThrow(TypeError);
        expect(() => createEngine(s2)).toThrow(TypeError);
        expect(() => inspectClocks(s2)).toThrow(TypeError);
        closeStore(s2);
      }
    } finally {
      rmSync(dir, { force: true, recursive: true });
    }
  });
});
