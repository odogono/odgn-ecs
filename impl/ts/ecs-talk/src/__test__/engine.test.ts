// What corpus/steps can't say, adapted from OdgnEcsEngine's
// odgn_ecs_engine_test.exs and timers_test.exs.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, test } from 'bun:test';

import {
  DatabaseType,
  createDatabase,
  registerSqliteBackend,
  sqliteBackend
} from '@odgn/ecs-sqlite';
import { defineComponent, s } from '@odgn/ecs/component';
import {
  createEngine,
  dueTimers,
  ensureTables,
  instantUs,
  scheduleTimer,
  takeWaiting,
  timersOwnedBy
} from '@odgn/ecs/engine';
import type { StoreBackend } from '@odgn/ecs/experimental/store';
import { armSystems, createEntity, deleteEntity, put } from '@odgn/ecs/store';
import { createWorld } from '@odgn/ecs/world';

import {
  createEcsTalk,
  location,
  scheduleScriptTimer,
  timerArgs,
  timerCapability,
  toValue
} from '../index';

registerSqliteBackend();

const meta = defineComponent({
  id: 'meta',
  schema: { props: s.json().optional() }
});

const BELL = `on arm secs
  ask clock for now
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

describe('exclusive pumping and Fuel Slices', () => {
  test('disables Fuel Slices while retaining per-Run fuel limits', async () => {
    const world = await createWorld([location, meta], {
      type: DatabaseType.BUN
    });
    world.executeEDL('atom worker {}\nentity bot: worker {}');
    world.flush();
    const bot = world.getDefinitionNames().get('bot')!;

    const talk = createEcsTalk(world, { limits: { fuelPerRun: 100_000 } });
    talk.loadAtomScript(
      'worker',
      `on work
  put 0 into i
  repeat 3000 times
    put i + 1 into i
  end repeat
  return i
end work`
    );

    const p = talk.request(bot, 'work', [], 0n);
    const res = talk.pump(0n);
    expect(res.state).toBe('idle');
    const out = await talk.outcome(p);
    expect(out.kind).toBe('replied');

    // Per-Run limit is still enforced
    const limited = createEcsTalk(world, { limits: { fuelPerRun: 500 } });
    limited.loadAtomScript(
      'worker',
      `on work
  put 0 into i
  repeat 3000 times
    put i + 1 into i
  end repeat
  return i
end work`
    );
    const p2 = limited.request(bot, 'work', [], 0n);
    limited.pump(0n);
    const out2 = await limited.outcome(p2);
    expect(out2.kind).toBe('failed');

    await world.close();
  });
});

describe('entity ID reuse safety', () => {
  test('prevents an existing Script Group from seeing a replacement across resolve, Elements, find, properties, and dispatch', async () => {
    const world = await createWorld([location, meta], {
      type: DatabaseType.BUN
    });
    world.executeEDL(
      'atom bell {}\nentity tower: bell { meta { props: { id: "tower" } } }\nentity chapel: bell { meta { props: { id: "chapel" } } location { in: $tower } }'
    );
    world.flush();
    const { store } = world;
    const tower = world.getDefinitionNames().get('tower')!;
    const chapel = world.getDefinitionNames().get('chapel')!;

    const talk = createEcsTalk(world);
    talk.loadAtomScript(
      'bell',
      `on check eid
  ask world to resolve eid
  if it is nothing then
    return "gone"
  end if
  put the meta of it into m
  if m is nothing then
    return "no-meta"
  end if
  return "alive"
end check

on count_elements
  return the number of elements of the target
end count_elements

on find_meta
  ask world to find the target, "meta"
  return the length of it
end find_meta

on try_change thing
  change thing, "meta", { props: { id: "mutated" } }
  return "changed"
end try_change

on read_id eid
  ask world to resolve eid
  if it is nothing then
    return "gone"
  end if
  put the meta of it into m
  put the props of m into p
  return the id of p
end read_id`
    );

    const engine = createEngine(store, talk);
    const oldChapelHandle = talk.handle(chapel);

    // Step 1: delete chapel and reuse its ID (placed back inside tower) inside an open Step that rolls back
    const rFail = await engine.step(async step => {
      deleteEntity(step.store, chapel);
      const reused = createEntity(step.store);
      expect(reused).toBe(chapel);
      put(step.store, reused, 'meta', { props: { id: 'replacement' } });
      put(step.store, reused, 'location', { in: tower });

      // Existing Script Group must NOT see the replacement via resolve, Elements, find, or change
      const pResolve = talk.request(
        tower,
        'check',
        [toValue(chapel)],
        BigInt(instantUs(0))
      );
      const pCount = talk.request(
        tower,
        'count_elements',
        [],
        BigInt(instantUs(0))
      );
      const pFind = talk.request(tower, 'find_meta', [], BigInt(instantUs(0)));
      const pChange = talk.request(
        tower,
        'try_change',
        [oldChapelHandle.value],
        BigInt(instantUs(0))
      );
      step.pump();

      expect(await talk.outcome(pResolve)).toEqual({
        kind: 'replied',
        value: toValue('gone')
      });
      expect(await talk.outcome(pCount)).toEqual({
        kind: 'replied',
        value: toValue(0)
      });
      expect(await talk.outcome(pFind)).toEqual({
        kind: 'replied',
        value: toValue(0)
      });
      expect((await talk.outcome(pChange)).kind).toBe('failed');
      expect(() => talk.handle(chapel)).toThrow(/was replaced/);
      throw new Error('rollback reuse');
    });
    expect(rFail.ok).toBe(false);
    if (!rFail.ok) {
      expect(rFail.error).toEqual(new Error('rollback reuse'));
    }

    // After rollback, the original chapel is alive again on the existing Group
    const rAfterRollback = await engine.step(async step => {
      const pResolve = talk.request(
        tower,
        'read_id',
        [toValue(chapel)],
        BigInt(instantUs(0))
      );
      const pCount = talk.request(
        tower,
        'count_elements',
        [],
        BigInt(instantUs(0))
      );
      step.pump();
      return [await talk.outcome(pResolve), await talk.outcome(pCount)];
    });
    expect(rAfterRollback.ok).toBe(true);
    if (rAfterRollback.ok) {
      expect(rAfterRollback.output.result).toEqual([
        { kind: 'replied', value: toValue('chapel') },
        { kind: 'replied', value: toValue(1) }
      ]);
    }

    // Step 2: commit deletion + replacement reusing chapel's ID
    const rCommit = await engine.step(step => {
      deleteEntity(step.store, chapel);
      const reused = createEntity(step.store);
      expect(reused).toBe(chapel);
      put(step.store, reused, 'meta', { props: { id: 'replacement' } });
      put(step.store, reused, 'location', { in: tower });
    });
    expect(rCommit.ok).toBe(true);
    expect(() => talk.handle(chapel)).toThrow(/was replaced/);

    // A fresh adapter opened against committed state sees the replacement's own data
    const fresh = createEcsTalk(world);
    fresh.loadAtomScript(
      'bell',
      `on read_id eid
  ask world to resolve eid
  if it is nothing then
    return "gone"
  end if
  put the meta of it into m
  put the props of m into p
  return the id of p
end read_id`
    );
    const pFresh = fresh.request(tower, 'read_id', [toValue(chapel)], 0n);
    fresh.pump(0n);
    expect(await fresh.outcome(pFresh)).toEqual({
      kind: 'replied',
      value: toValue('replacement')
    });

    await world.close();
  });

  test('a Handle taken during a rolled-back creation never matches a later entity reusing that ID', async () => {
    const world = await createWorld([location, meta], {
      type: DatabaseType.BUN
    });
    const { store } = world;
    const talk = createEcsTalk(world);
    const engine = createEngine(store, talk);

    let rolledBackId = 0;
    const rFail = await engine.step(step => {
      rolledBackId = createEntity(step.store);
      talk.handle(rolledBackId);
      throw new Error('abort creation');
    });
    expect(rFail.ok).toBe(false);
    if (!rFail.ok) {
      expect(rFail.error).toEqual(new Error('abort creation'));
    }

    const nextId = createEntity(store);
    expect(nextId).toBe(rolledBackId);
    expect(() => talk.handle(nextId)).toThrow(/was replaced/);

    await world.close();
  });
});
