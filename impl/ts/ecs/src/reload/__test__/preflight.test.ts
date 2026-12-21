import { expect, onTestFinished, test } from 'bun:test';

import { applyReload, createReloadSession, preflightReload } from '..';
import { defineComponent, s } from '../../component';
import { composeEDL, isEDLChanged } from '../../edl';
import { edlRecord } from '../../edl/record';
import {
  createEngine,
  ensureTables,
  insertWaiting,
  putWorldTime,
  scheduleTimer,
  storedWorldTime,
  takeWaiting,
  timersOwnedBy
} from '../../engine';
import { startRecording } from '../../inspect';
import { createFrameLoop } from '../../loop';
import {
  armSystems,
  createEntity,
  deleteEntity,
  ensureEntity,
  entityGeneration,
  get,
  nextDue,
  put,
  rollbackTo,
  runSystem,
  savepoint,
  takeChanges
} from '../../store';
import { createWorld } from '../../world';

const point = defineComponent({ id: 'p', schema: { x: s.int(), y: s.int() } });
const open = async () => {
  const world = await createWorld([point]);
  onTestFinished(() => world.close());
  const composition = composeEDL('entity gate { p { x: 10 y: 20 } }');
  world.executeEDL(composition);
  const session = createReloadSession(world, { composition });
  return { composition, session, world };
};

test('Reload uses the frozen include and refreshes a held proxy without taking changes', async () => {
  const { composition, session, world } = await open();
  const gate = world.query({ entity: world.get(1)!, with: ['p'] })!;
  const held = gate.p!;
  takeChanges(world.store);
  put(world.store, 1, 'p', { x: 10, y: 30 });
  let text = 'entity gate { p { x: 15 y: 20 } }';
  let reads = 0;
  const result = preflightReload(session, {
    edl: 'include "gate.edl"',
    path: '/main.edl',
    readFile: () => {
      reads++;
      return text;
    }
  });
  text = 'invalid';
  if (result.status !== 'ready') {
    throw new Error(JSON.stringify(result));
  }
  const row = result.plan.entities[0]!;
  if (!row.components) {
    throw new Error('Missing gate');
  }
  expect(row.components.p).toEqual({ x: 15, y: 30 });
  expect(row.authored.p).toEqual({ x: 15, y: 20 });
  expect(row.changes.map(c => c.action)).toEqual(['apply', 'preserve']);
  expect(result.plan.composition.entities[0]!.components.p!.x).toBe(15);
  expect(reads).toBe(1);
  expect(Object.isFrozen(row.components.p)).toBe(true);
  expect(held.y).toBe(20);
  expect(isEDLChanged(world, composition)).toBe(false);
  expect(applyReload(session, result.plan)).toMatchObject({
    report: { ids: { gate: 1 } },
    status: 'applied'
  });
  expect(reads).toBe(1);
  expect(session.composition).toBe(result.plan.composition);
  expect(held).toEqual({ x: 15, y: 30 });
  expect(takeChanges(world.store)).toEqual([
    [1, 'p', 'changed', { x: 15, y: 30 }]
  ]);
  held.y = 42;
  world.flush();
  expect(get(world.store, 1, 'p')).toEqual({ x: 15, y: 42 });
  expect(edlRecord(world).getEDLValues(1).p).toEqual({ x: 15, y: 20 });
});

test('successful Reload leaves clocks, schedules and queued input for the Host', async () => {
  const { session, world } = await open();
  const { store } = world;
  ensureTables(store);
  const plan = ready(session, 'entity gate {p {x:17 y:20}}');
  world.setTime(12.5);
  putWorldTime(store, 42);
  const systems = [{ every: 10, name: 'pulse' }];
  armSystems(store, systems, 40);
  scheduleTimer(store, {
    at: 50_000,
    message: 'bell',
    name: 'ring',
    owner: 1,
    script: 'host'
  });
  const timers = timersOwnedBy(store, 1);
  insertWaiting(store, 1, 'open gate');
  expect(applyReload(session, plan).status).toBe('applied');
  expect(world.time).toBe(12.5);
  expect(storedWorldTime(store)).toBe(42);
  expect(nextDue(store, systems)).toBe(50);
  expect(timersOwnedBy(store, 1)).toEqual(timers);
  expect(takeWaiting(store)).toEqual([{ actor: 1, input: 'open gate' }]);
  expect(takeWaiting(store)).toEqual([]);
});

test('an unexpected proxy failure after acknowledged commit advances the session and stops play', async () => {
  const { session, world } = await open();
  const held = world.query({ entity: world.get(1)!, with: ['p'] })!.p!;
  const plan = ready(session, 'entity gate {p {x:17 y:20}}');
  const engine = createEngine(world.store);
  const { backend } = world.store;
  const commit = backend.commit.bind(backend);
  backend.commit = () => {
    commit();
    Object.freeze(held);
  };
  expect(() => applyReload(session, plan)).toThrow(
    /Reload committed but proxy refresh failed/
  );
  expect(session.composition).toBe(plan.composition);
  expect(get(world.store, 1, 'p')?.x).toBe(17);
  expect(engine.isStopped).toBe(true);
});

test('busy precedes reading source, including untouched scopes, writes, deletes and execution', async () => {
  const { session, world } = await open();
  const plan = ready(session);
  const check = () => {
    expect(preflightReload(session, { edl: 'bad syntax' }).status).toBe('busy');
    expect(applyReload(session, plan).status).toBe('busy');
  };
  const scope = world.openChanges();
  check();
  scope.discard();
  savepoint(world.store, 'host');
  check();
  rollbackTo(world.store, 'host');
  runSystem(world.store, { every: 1, name: 'check', run: check }, 1, null);
  createFrameLoop(world, [{ name: 'check', run: check }]).frame();
  const engine = createEngine(world.store, undefined, { onStep: check });
  expect(
    (
      await engine.step(() => {
        check();
      })
    ).ok
  ).toBe(true);
  const gate = world.query({ entity: world.get(1)!, with: ['p'] })!;
  gate.p!.x = 11;
  check();
  expect(get(world.store, 1, 'p')).toEqual({ x: 10, y: 20 });
  world.flush();
  expect(preflightReload(session, {}).status).toBe('ready');
  expect(applyReload(session, plan).status).toBe('stale');
  world.delete(gate);
  check();
  expect(get(world.store, 1, 'p')).toEqual({ x: 11, y: 20 });
});

test('conflicts carry original and effective values and Override locations', async () => {
  const { session, world } = await open();
  put(world.store, 1, 'p', { x: 12, y: 20 });
  const preview = preflightReload(session, {
    edl: 'entity gate { p { x: 10 y: 20 } }\noverride gate { p { x: 15 } }'
  });
  expect(preview.status).toBe('conflict');
  expect(preview.diagnostics[0]).toMatchObject({
    line: 2,
    name: 'gate',
    path: ['p', 'x'],
    provenance: { winner: { kind: 'override' } },
    values: {
      baseline: { present: true, value: 10 },
      candidate: { present: true, value: 15 },
      live: { present: true, value: 12 }
    }
  });
  expect(preview.diagnostics[0]!.related[0]!.line).toBe(1);
  expect('plan' in preview).toBe(false);
});

test('missing baseline and Script changes cannot produce a ready plan', async () => {
  const { composition, world } = await open();
  const mismatch = createReloadSession(world, {
    composition: composeEDL('entity other {}')
  });
  expect(preflightReload(mismatch, {}).status).toBe('restart_required');
  const unavailable = createReloadSession(world, { adapter: {}, composition });
  expect(preflightReload(unavailable, {})).toMatchObject({
    diagnostics: [{ kind: 'unsupported_adapter' }],
    status: 'restart_required'
  });
  const scripts = { 'gate.talk': 'loaded' };
  const session = createReloadSession(world, {
    composition,
    scriptSources: scripts
  });
  scripts['gate.talk'] = 'edited';
  expect(preflightReload(session, { scripts }).status).toBe('restart_required');
  expect(
    preflightReload(session, { edl: 'atom parent {} entity gate: parent {}' })
      .status
  ).toBe('restart_required');
  expect(
    preflightReload(session, { edl: 'entity gate {p {x:1 y:2}}' }).status
  ).toBe('ready');
});

test('new time defaults are frozen in the plan without registering the definition', async () => {
  const { session, world } = await open();
  const result = preflightReload(session, {
    edl: 'def stamp { at: timestamp default current_timestamp }\nentity gate { stamp {} }'
  });
  if (result.status !== 'ready') {
    throw new Error(JSON.stringify(result));
  }
  expect(String(result.plan.entities[0]!.components!.stamp!.at)).toMatch(
    /\.\d{3}Z$/
  );
  expect(world.store.components.has('stamp')).toBe(false);
  await Bun.sleep(10);
  expect(applyReload(session, result.plan).status).toBe('applied');
  const stamp = result.plan.entities[0]!.components!.stamp;
  expect(get(world.store, 1, 'stamp')).toEqual(stamp);
  expect(edlRecord(world).getEDLValues(1).stamp).toEqual(stamp);
  expect(applyReload(session, ready(session))).toMatchObject({
    report: { noop: true },
    status: 'applied'
  });
});

test('Build leaves an omitted optional property as null and preview rewrites a pre-fix fallback', async () => {
  const composition = composeEDL('def p { x: int }\nentity gate { p {} }');
  const world = await createWorld(composition);
  onTestFinished(() => world.close());
  expect(get(world.store, 1, 'p')).toEqual({ x: null });
  expect(edlRecord(world).getEDLValues(1).p).toEqual({ x: null });

  const session = createReloadSession(world, { composition });
  const noop = preflightReload(session, {});
  if (noop.status !== 'ready') {
    throw new Error(JSON.stringify(noop));
  }
  const noopRow = noop.plan.entities[0]!;
  if (!noopRow.components) {
    throw new Error('Missing gate');
  }
  expect(noopRow.changes).toEqual([]);

  // Simulate a World built before #113 where Build filled omitted `x: int` with 0
  put(world.store, 1, 'p', { x: 0 });
  edlRecord(world).setEDLValues(1, { p: { x: 0 } });
  const result = preflightReload(session, {});
  if (result.status !== 'ready') {
    throw new Error(JSON.stringify(result));
  }
  const row = result.plan.entities[0]!;
  if (!row.components) {
    throw new Error('Missing gate');
  }
  expect(row.changes).toEqual([
    {
      action: 'apply',
      baseline: { present: true, value: 0 },
      candidate: { present: true, value: null },
      live: { present: true, value: 0 },
      path: ['p', 'x']
    }
  ]);
});

const ready = (
  session: Awaited<ReturnType<typeof open>>['session'],
  edl?: string
) => {
  const result = preflightReload(session, { edl });
  if (result.status !== 'ready') {
    throw new Error(JSON.stringify(result));
  }
  return result.plan;
};

test('plans belong to one session and opening, including no-ops and renames', async () => {
  const { composition, session, world } = await open();
  const other = createReloadSession(world, { composition });
  const first = ready(session);
  const second = ready(session);
  const third = ready(other);
  expect(applyReload(other, first).status).toBe('stale');
  expect(applyReload(session, { ...first }).status).toBe('stale');
  takeChanges(world.store);
  expect(applyReload(session, first).status).toBe('applied');
  expect(applyReload(session, first).status).toBe('stale');
  expect(applyReload(session, second).status).toBe('stale');
  expect(applyReload(other, third).status).toBe('stale');
  const edit = ready(
    session,
    'entity gate {p {x:10 y:20}} override gate {p {x:10}}'
  );
  expect(applyReload(session, edit).status).toBe('applied');
  expect(takeChanges(world.store)).toEqual([]);
  const life = entityGeneration(world.store, 1);
  expect(
    applyReload(session, ready(session, 'entity door was gate {p {x:10 y:20}}'))
      .status
  ).toBe('applied');
  expect(entityGeneration(world.store, 1)).toBe(life);
  const id = createEntity(world.store);
  const pending = ready(
    session,
    'def link {to: eid} entity door {link {to:2}}'
  );
  deleteEntity(world.store, id);
  ensureEntity(world.store, id);
  expect(applyReload(session, pending).status).toBe('stale');
});

const candidate =
  'def tag {} entity gate {p {x:17 y:20}} entity extra {tag {}}';

test('failure after allocation restores schema, history, proxy and unconsumed changes', async () => {
  const { composition, session, world } = await open();
  const { store } = world;
  const held = world.query({ entity: world.get(1)!, with: ['p'] })!.p!;
  takeChanges(store);
  held.y = 33;
  world.flush();
  const history = startRecording(world, { previous: true });
  if (history.status !== 'ok') {
    throw new Error('Unexpected busy Recording');
  }
  const preview = ready(session, candidate);
  const write = store.backend.write;
  store.backend.write = (c, rows) => {
    if (c.name === 'tag') {
      throw new Error('injected write failure');
    }
    write.call(store.backend, c, rows);
  };
  expect(applyReload(session, preview).status).toBe('failed');
  store.backend.write = write;
  expect(history.value.read().records).toEqual([]);
  expect(store.components.has('tag')).toBe(false);
  expect(world.componentTypes).not.toContain('tag');
  expect(world.getDefinitionNames().has('extra')).toBe(false);
  expect(session.composition).toBe(composition);
  expect(edlRecord(world).getEDLValues(1).p).toEqual({ x: 10, y: 20 });
  expect(takeChanges(store)).toEqual([[1, 'p', 'changed', { x: 10, y: 33 }]]);
  expect(held).toEqual({ x: 10, y: 33 });
  held.y = 36;
  world.flush();
  expect(get(store, 1, 'p')).toEqual({ x: 10, y: 36 });
  expect(applyReload(session, ready(session, candidate))).toMatchObject({
    report: { ids: { extra: 3 } },
    status: 'applied'
  });
  expect(held).toEqual({ x: 17, y: 36 });
  // Commit 1 is the intervening proxy flush. All Reload writes belong to commit 2.
  expect(history.value.read({ after: 1 }).records).toMatchObject([
    {
      commit: 2,
      component: 'p',
      data: { x: 17, y: 36 },
      kind: 'changed',
      previous: { data: { x: 10, y: 36 } }
    },
    { commit: 2, component: 'edl_definition', kind: 'added' },
    { commit: 2, component: 'tag', kind: 'added' }
  ]);
});

for (const operation of ['commit', 'rollback'] as const) {
  test(`lost ${operation} acknowledgement stops play`, async () => {
    const { session, world } = await open();
    const { store } = world;
    const engine = createEngine(store);
    const plan = ready(session, candidate);
    const backend = store.backend;
    if (operation === 'rollback') {
      backend.write = () => {
        throw new Error('write failed');
      };
    }
    const finish = backend[operation].bind(backend);
    let attempts = 0;
    backend[operation] = () => {
      attempts++;
      finish();
      throw new Error('lost acknowledgement');
    };
    expect(applyReload(session, plan).status).toBe('recovery_required');
    expect(attempts).toBe(1);
    expect(engine.isStopped).toBe(true);
    expect(get(store, 1, 'p')?.x).toBe(operation === 'commit' ? 17 : 10);
    expect(applyReload(session, plan).status).toBe('recovery_required');
    expect(() =>
      runSystem(store, { every: 1, name: 'test', run: () => {} }, 1, null)
    ).toThrow(/recovery/);
  });
}
