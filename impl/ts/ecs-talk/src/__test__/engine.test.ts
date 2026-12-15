// What corpus/steps can't say, adapted from OdgnEcsEngine's
// odgn_ecs_engine_test.exs and timers_test.exs.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, test } from 'bun:test';

import { defineComponent, s } from '@odgn/ecs/component';
import { DatabaseType, createDatabase } from '@odgn/ecs/db';
import {
  createEngine,
  dueTimers,
  ensureTables,
  instantUs,
  scheduleTimer,
  takeWaiting,
  timersOwnedBy
} from '@odgn/ecs/engine';
import { sqliteBackend, type StoreBackend } from '@odgn/ecs/experimental/store';
import { armSystems, deleteEntity } from '@odgn/ecs/store';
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

describe('commit retries with Scripts (ADR 0006)', () => {
  test('retries a SQLITE_BUSY commit without repeating Script, System, Host input, or output callbacks', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'odgn-talk-retry-'));
    const path = join(dir, 'world.db');
    let blocker: Awaited<ReturnType<typeof createDatabase>> | undefined;
    try {
      const db = await createDatabase({ path, type: DatabaseType.BUN });
      blocker = await createDatabase({ path, type: DatabaseType.BUN });
      const inner = sqliteBackend(db);
      // Set DELETE mode after sqliteBackend's applyJournalMode so a second
      // connection's SHARED read lock triggers a genuine SQLITE_BUSY on COMMIT.
      db.exec('PRAGMA journal_mode = DELETE');
      db.exec('PRAGMA busy_timeout = 0');
      blocker.exec('PRAGMA busy_timeout = 0');
      let holdLock = false;
      let commitAttempts = 0;
      let busyErrors = 0;
      const wrapped: StoreBackend = {
        ...inner,
        commit: () => {
          if (holdLock) {
            blocker!.exec('BEGIN');
            blocker!.exec('SELECT count(*) FROM entities');
          }
          for (let attempt = 0; attempt < 2; attempt++) {
            commitAttempts += 1;
            try {
              inner.commit();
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
      };

      const world = await createWorld([location, meta], { backend: wrapped });
      world.executeEDL(
        'atom bell {}\nentity tower: bell { meta { props: { id: "tower" } } }'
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
      const tower = world.getDefinitionNames().get('tower')!;

      let inputRuns = 0;
      let outputRuns = 0;
      let systemRuns = 0;
      const chime = {
        every: 100,
        name: 'chime',
        run: (
          _eids: unknown,
          step: { deliver: (d: { message: string; to: number }) => unknown }
        ) => {
          systemRuns += 1;
          step.deliver({ message: 'ring', to: tower });
        }
      };
      const engine = createEngine(store, talk, {
        output: () => {
          outputRuns += 1;
          return shown.length;
        },
        systems: [chime]
      });
      armSystems(store, [chime], 0);

      holdLock = true;
      const r = await engine.step(step => {
        inputRuns += 1;
        step.deliver({ message: 'ring', to: tower });
      });
      expect(r.ok).toBe(true);
      expect(inputRuns).toBe(1);
      expect(outputRuns).toBe(1);
      expect(shown).toEqual([[tower, 'ding']]);
      expect(busyErrors).toBe(1);
      expect(commitAttempts).toBe(2);

      // System delivering to a Script also runs once across a retried commit
      commitAttempts = 0;
      busyErrors = 0;
      outputRuns = 0;
      holdLock = true;
      await engine.advance(100);
      expect(systemRuns).toBe(1);
      expect(outputRuns).toBe(1);
      expect(shown).toEqual([
        [tower, 'ding'],
        [tower, 'ding']
      ]);
      expect(busyErrors).toBe(1);
      expect(commitAttempts).toBe(2);

      await world.close();
    } finally {
      blocker?.close();
      rmSync(dir, { force: true, recursive: true });
    }
  });
});
