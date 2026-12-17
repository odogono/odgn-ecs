// What corpus/steps can't say, adapted from OdgnEcsEngine's
// odgn_ecs_engine_test.exs and timers_test.exs.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, test } from 'bun:test';

import { ScriptError } from '@northtalk/ts';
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
import {
  armSystems,
  begin,
  commit,
  createEntity,
  deleteEntity,
  ensureEntity,
  get,
  put,
  release,
  rollback,
  rollbackTo,
  savepoint
} from '@odgn/ecs/store';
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
  test('restart between deletion commit and the follow-up takes the abandoned input', async () => {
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
    await engine.step(() => deleteEntity(store, tower));
    expect(engine.nextDeadline()).toBe(engine.worldTime);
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
      ensureEntity(step.store, chapel);
      put(step.store, chapel, 'meta', { props: { id: 'replacement' } });
      put(step.store, chapel, 'location', { in: tower });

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
      ensureEntity(step.store, chapel);
      put(step.store, chapel, 'meta', { props: { id: 'replacement' } });
      put(step.store, chapel, 'location', { in: tower });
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

  test('the same Group can take fresh Handles after rollback and deletion while another Request waits', async () => {
    const { store, talk, tower } = await setup();
    const engine = createEngine(store, talk);
    let answered = false;
    const waiting = await engine.step(step =>
      step.ask(
        { asks: 'request', message: 'slow', to: tower },
        { actor: tower, input: 'slow' },
        (_, outcome) => {
          answered = outcome.kind === 'replied';
        }
      )
    );
    expect(waiting.ok && waiting.output.result).toBe('waiting');
    const create = () => talk.handle(createEntity(store)).native.eid;
    const refused = await engine.step(() => {
      savepoint(store, 'place');
      const id = create();
      rollbackTo(store, 'place');
      return id;
    });
    const placed = await engine.step(create);
    if (!refused.ok || !placed.ok) {
      throw new Error('placement failed');
    }
    expect(placed.output.result).toBe(refused.output.result + 1);
    const id = placed.output.result;
    expect((await engine.step(() => deleteEntity(store, id))).ok).toBe(true);
    const next = await engine.step(create);
    expect(next.ok && next.output.result).toBe(id + 1);
    expect(() => talk.handle(id)).toThrow(/object gone/);
    await engine.advance(2000);
    expect(answered).toBe(true);
    expect(takeWaiting(store)).toEqual([]);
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

    begin(store);
    rollback(store);
    ensureEntity(store, rolledBackId);
    expect(() => talk.handle(rolledBackId)).toThrow(/was replaced/);

    await world.close();
  });
});

describe('Receiver lifetimes', () => {
  test('rollback permits explicit reuse if no Handle was taken', async () => {
    const { store, talk } = await setup();
    begin(store);
    savepoint(store, 'inner');
    const id = createEntity(store);
    rollbackTo(store, 'inner');
    ensureEntity(store, id);
    rollback(store);
    ensureEntity(store, id);
    expect(talk.handle(id).native.eid).toBe(id);
  });

  test('binds a direct Script and IDs without Handles to their first creation', async () => {
    const { chapel, store, talk } = await setup();
    const original = talk.handle(chapel);
    talk.loadServiceScript(
      'probe',
      `on forward old
      send peek to old and wait
      return it
    end forward

    on probe_old old
      return the meta of old is nothing
    end probe_old`
    );
    talk.loadEntityScript(
      chapel,
      `on peek
      return the id of the props of the meta of me
    end peek`
    );
    const peek = () => talk.request(chapel, 'peek', [], 0n);
    expect(await talk.outcome(peek())).toEqual({
      kind: 'replied',
      value: toValue('chapel')
    });
    begin(store);
    savepoint(store, 'inner');
    deleteEntity(store, chapel);
    ensureEntity(store, chapel);
    release(store, 'inner');
    talk.dropHandle(chapel);
    expect(talk.isScripted(chapel)).toBe(false);
    expect(peek).toThrow(/object gone/);
    rollback(store);
    expect(talk.handle(chapel)).toBe(original);
    expect(await talk.outcome(peek())).toEqual({
      kind: 'replied',
      value: toValue('chapel')
    });
    deleteEntity(store, chapel);
    ensureEntity(store, chapel);
    put(store, chapel, 'meta', { props: { id: 'replacement' } });
    talk.pump(0n);
    expect(talk.isScripted(chapel)).toBe(false);
    expect(peek).toThrow(/object gone/);
    const read = talk.requestService(
      'probe',
      'probe_old',
      [original.value],
      0n
    );
    expect(await talk.outcome(read)).toEqual({
      kind: 'replied',
      value: toValue(true)
    });
    const stale = talk.requestService('probe', 'forward', [original.value], 0n);
    talk.pumpUntilIdle(0n);
    const failed = await talk.outcome(stale);
    expect(
      failed.kind === 'failed' &&
        failed.error instanceof ScriptError &&
        failed.error.data.get('error').get('code').asText()
    ).toBe('object gone');
    const unseen = createEntity(store);
    begin(store);
    deleteEntity(store, unseen);
    commit(store);
    ensureEntity(store, unseen);
    expect(() => talk.handle(unseen)).toThrow(/object gone/);
    const fresh = createEntity(store);
    expect(talk.handle(fresh).native.eid).toBe(fresh);
  });

  test('holds a cascaded Request through nested rollback and releases it overdue', async () => {
    const parent = defineComponent({
      id: 'parent',
      schema: { ref: s.entityId().onDelete('cascade') }
    });
    const world = await createWorld([parent, location]);
    const { store } = world;
    const root = createEntity(store);
    const child = createEntity(store);
    put(store, child, 'parent', { ref: root });
    const talk = createEcsTalk(world);
    talk.loadEntityScript(
      child,
      'on slow\n wait 2 s\n return "done"\nend slow'
    );
    const pending = talk.request(child, 'slow', [], 0n);
    begin(store);
    deleteEntity(store, root);
    savepoint(store, 'inner');
    rollbackTo(store, 'inner');
    talk.pump(3_000_000n);
    expect(await talk.outcome(pending)).toEqual({ kind: 'waiting' });
    rollback(store);
    talk.pump(3_000_000n);
    expect(await talk.outcome(pending)).toEqual({
      kind: 'replied',
      value: toValue('done')
    });
    await world.close();
  });

  test('commit fails outstanding Requests and Decisions and leaves Services running', async () => {
    const { chapel, store, talk } = await setup();
    talk.loadEntityScript(chapel, BELL);
    talk.loadServiceScript('service', BELL);
    const service = talk.requestService('service', 'slow', [], 0n);
    const request = talk.request(chapel, 'slow', [], 0n);
    const decision = talk.decide(chapel, 'judge');
    deleteEntity(store, chapel);
    talk.pump(3_000_000n);
    for (const pending of [request, decision]) {
      expect(await talk.outcome(pending)).toMatchObject({
        error: { code: 'object gone' },
        kind: 'failed'
      });
    }
    expect(await talk.outcome(service)).toEqual({
      kind: 'replied',
      value: toValue('done')
    });
  });

  test('rejects stale nested Handles and numeric References while accepting numeric data', async () => {
    const { chapel, store, talk, tower } = await setup();
    talk.loadEntityScript(
      tower,
      `on link old
      change me, "location", {in: old}
    end link
    on write_data old
      change me, "meta", {props: {ids: [old]}}
    end write_data`
    );
    const old = talk.handle(chapel).value;
    begin(store);
    deleteEntity(store, chapel);
    ensureEntity(store, chapel);
    for (const [name, arg] of [
      ['link', old],
      ['link', toValue(chapel)],
      ['write_data', old]
    ] as const) {
      expect(
        (await talk.outcome(talk.request(tower, name, [arg], 0n))).kind
      ).toBe('failed');
    }
    expect(get(store, tower, 'location')).toBeUndefined();
    expect(
      (
        await talk.outcome(
          talk.request(tower, 'write_data', [toValue(chapel)], 0n)
        )
      ).kind
    ).toBe('replied');
    expect(get(store, tower, 'meta')).toEqual({ props: { ids: [chapel] } });
    rollback(store);
  });

  test('a failed cancellation continuation stops the engine and leaves its Waiting row for restart', async () => {
    const { chapel, store, talk } = await setup();
    const engine = createEngine(store, talk);
    await engine.step(step =>
      step.ask(
        { asks: 'request', message: 'slow', to: chapel },
        { actor: chapel, input: 'slow' },
        () => {
          throw new Error('continuation failed');
        }
      )
    );
    await engine.step(() => deleteEntity(store, chapel));
    expect(engine.nextDeadline()).toBe(0);
    await expect(engine.advance(0)).rejects.toThrow(/continuation failed/);
    await expect(engine.advance(1)).rejects.toThrow(/stopped/);
    expect(takeWaiting(store)).toEqual([{ actor: chapel, input: 'slow' }]);
  });
});
