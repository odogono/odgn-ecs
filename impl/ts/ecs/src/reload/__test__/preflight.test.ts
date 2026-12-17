import { expect, onTestFinished, test } from 'bun:test';

import { createReloadSession, preflightReload } from '..';
import { defineComponent, s } from '../../component';
import { composeEDL, isEDLChanged } from '../../edl';
import { createEngine } from '../../engine';
import { createFrameLoop } from '../../loop';
import {
  get,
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

test('Preflight reads only stored data and retains both the proxy and the Change set', async () => {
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
  expect(takeChanges(world.store)).toEqual([
    [1, 'p', 'changed', { x: 10, y: 30 }]
  ]);
});

test('busy precedes reading source, including untouched scopes, writes, deletes and execution', async () => {
  const { session, world } = await open();
  const check = () =>
    expect(preflightReload(session, { edl: 'bad syntax' }).status).toBe('busy');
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
});

test('the first preview exposes a Build fallback for an omitted optional property', async () => {
  const composition = composeEDL('def p { x: int }\nentity gate { p {} }');
  const world = await createWorld(composition);
  onTestFinished(() => world.close());
  const session = createReloadSession(world, { composition });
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
  expect(get(world.store, 1, 'p')).toEqual({ x: 0 });
});
