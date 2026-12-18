import { expect, onTestFinished, test } from 'bun:test';

import { defineComponent, removeComponent, s } from '../../component';
import { createEngine } from '../../engine';
import { createFrameLoop } from '../../loop';
import {
  closeStore,
  deleteEntity,
  ensureEntity,
  get,
  openStore,
  runSystem,
  takeChanges
} from '../../store';
import { createWorld } from '../../world';
import {
  inspectChanges,
  inspectClocks,
  inspectDefinitions,
  inspectEntities,
  inspectEntity,
  inspectReferences,
  inspectSchedules,
  startRecording,
  type Inspection
} from '../index';

const ok = <T>(read: Inspection<T>) => {
  if (read.status !== 'ok') {
    throw new Error('unexpected busy inspection');
  }
  return read.value;
};

const stats = defineComponent({
  id: 'stats',
  schema: { hp: s.int(), tags: s.json<string[]>().optional() }
});

test('detached reads preserve pending writes, query order, caches and stored data', async () => {
  const world = await createWorld([stats]);
  onTestFinished(() => world.close());
  const a = world.create({ stats: { hp: 10, tags: ['safe'] } });
  const b = world.create({ stats: { hp: 20 } });
  world.flush();
  takeChanges(world.store);
  a.stats.hp = 30;
  const c = world.create({ stats: { hp: 25 } });
  const before = new Map(world.entityCache);
  const page = ok(
    inspectEntities(world, {
      limit: 1,
      offset: 1,
      orderBy: [['stats', 'hp']],
      where: [['stats', 'hp', '>', 20]]
    })
  );
  const inspected = ok(inspectEntity(world, a.id))!;
  expect(page).toEqual([{ id: a.id, lifetime: inspected.lifetime }]);
  expect(inspected.components.stats?.hp).toBe(30);
  expect(inspected.storedBeforePending.stats?.hp).toBe(10);
  const stored = ok(inspectEntity(world.store, a.id))!;
  expect(stored.lifetime).toBe(inspected.lifetime);
  expect(stored.components.stats?.hp).toBe(10);
  expect(stored.storedBeforePending).toEqual({});
  expect(ok(inspectEntity(world, c.id))!.storedBeforePending.stats).toBeNull();
  expect(world.entityCache).toEqual(before);
  (inspected.components.stats!.tags as string[]).push('bad');
  (inspected.storedBeforePending.stats!.tags as string[]).push('bad');
  expect(a.stats.tags).toEqual(['safe']);
  expect(ok(inspectEntity(world, a.id))!.components.stats?.tags).toEqual([
    'safe'
  ]);
  expect(get(world.store, a.id, 'stats')?.tags).toEqual(['safe']);
  const defs = ok(inspectDefinitions(world));
  defs.find(d => d.name === 'stats')!.columns[0]!.name = 'bad';
  expect(world.store.components.get('stats')!.columns[0]!.name).toBe('hp');
  removeComponent(b, 'stats');
  expect(ok(inspectEntity(world, b.id))!.components.stats).toBeUndefined();
  expect(ok(inspectEntity(world, b.id))!.storedBeforePending.stats?.hp).toBe(
    20
  );
  world.delete(c);
  expect(ok(inspectEntity(world, c.id))).toBeNull();
  expect(
    ok(inspectEntities(world, { with: ['stats'] })).map(e => e.id)
  ).toEqual([a.id]);
  expect(takeChanges(world.store)).toEqual([]);
  world.flush();
  expect(get(world.store, a.id, 'stats')?.hp).toBe(30);
  expect(get(world.store, b.id, 'stats')).toBeUndefined();
  expect(ok(inspectEntity(world.store, c.id))).toBeNull();
});

test('Change set reads detach nested data and leave pending edits for the next flush', async () => {
  const world = await createWorld([stats]);
  onTestFinished(() => world.close());
  const a = world.create({ stats: { hp: 10, tags: ['safe'] } });
  world.flush();
  a.stats.hp = 30;
  const changes = ok(inspectChanges(world));
  const change = changes.find(
    row => row.id === a.id && row.component === 'stats'
  )!;
  expect(change.data?.hp).toBe(10);
  (change.data!.tags as string[]).push('bad');
  expect(ok(inspectChanges(world.store))[0]!.data?.tags).toEqual(['safe']);
  expect(takeChanges(world.store)).toEqual([
    [a.id, 'stats', 'added', { hp: 10, tags: ['safe'] }]
  ]);
  expect(ok(inspectChanges(world))).toEqual([]);
  world.flush();
  expect(ok(inspectChanges(world))[0]!.data?.hp).toBe(30);
});

test('the engine, Frame loop and direct Systems keep separate time sources', async () => {
  const world = await createWorld([]);
  onTestFinished(() => world.close());
  const pulse = { every: 10, name: 'pulse', run: () => {} };
  const direct = { ...pulse, name: 'direct' };
  const engine = createEngine(world.store, undefined, { systems: [pulse] });
  await engine.advance(42);
  createFrameLoop(world, [], { frameMs: 6.25 }).frame();
  runSystem(world.store, direct, 3, null);
  expect(ok(inspectClocks(world))).toEqual({
    engineWorldTimeMs: 42,
    frameTimeMs: 6.25
  });
  const schedules = ok(inspectSchedules(world, [pulse], 'engine'));
  expect(schedules).toEqual([
    {
      every: 10,
      name: 'pulse',
      nextDue: 52,
      recordedAt: 42,
      timeSource: 'engine'
    }
  ]);
  schedules[0]!.recordedAt = 0;
  expect(ok(inspectSchedules(world, [direct], 'caller'))).toEqual([
    {
      every: 10,
      name: 'direct',
      nextDue: 13,
      recordedAt: 3,
      timeSource: 'caller'
    }
  ]);
  expect(engine.nextDeadline()).toBe(52);
  expect(world.time).toBe(6.25);
});

test('EDL metadata follows the live Entity and is detached', async () => {
  const world = await createWorld([]);
  onTestFinished(() => world.close());
  world.executeEDL('atom door {}\nentity gate: door {}');
  const id = world.getDefinitionNames().get('gate')!;
  const entity = ok(inspectEntity(world, id))!;
  expect(entity.definitionName).toBe('gate');
  expect(entity.lineage).toEqual(['door']);
  entity.lineage.pop();
  expect(ok(inspectEntity(world, id))!.lineage).toEqual(['door']);
  deleteEntity(world.store, id);
  ensureEntity(world.store, id);
  expect(ok(inspectEntity(world, id))).toMatchObject({
    definitionName: null,
    lineage: []
  });
});

test('malformed pages raise an argument error', () => {
  const store = openStore();
  onTestFinished(() => closeStore(store));
  expect(() => inspectChanges(store, { limit: -1 })).toThrow(TypeError);
  expect(() => inspectSchedules(store, [], 'engine', { offset: -1 })).toThrow(
    TypeError
  );
  // @ts-expect-error Runtime validation for untyped callers.
  expect(() => inspectSchedules(store, [], 'frame')).toThrow(TypeError);
  expect(() => inspectEntities(store, { offset: -1 })).toThrow(TypeError);
  expect(() => inspectDefinitions(store, { limit: 1.5 })).toThrow(TypeError);
  expect(() => inspectReferences(store, 1, 'incoming', { limit: -1 })).toThrow(
    TypeError
  );
  expect(() => inspectReferences(store, 0, 'outgoing')).toThrow(TypeError);
  // @ts-expect-error Runtime validation for untyped callers.
  expect(() => inspectReferences(store, 1, 'both')).toThrow(TypeError);
});

test('a nested direct System and a throwing System release only their own guards', () => {
  const store = openStore();
  onTestFinished(() => closeStore(store));
  const nested = { every: 1, name: 'inner', run: () => inspectEntities(store) };
  const promise = Promise.resolve(1);
  const result = runSystem(
    store,
    {
      every: 1,
      name: 'outer',
      run: () => {
        expect(runSystem(store, nested, 1, null).status).toBe('busy');
        expect(inspectDefinitions(store).status).toBe('busy');
        expect(startRecording(store).status).toBe('busy');
        return promise;
      }
    },
    1,
    null
  );
  expect(result).toBe(promise);
  expect(() =>
    runSystem(
      store,
      {
        ...nested,
        run: () => {
          throw new Error('failed');
        }
      },
      2,
      null
    )
  ).toThrow('failed');
  expect(ok(inspectEntities(store))).toEqual([]);
});

test('inspection is busy throughout a Frame and an awaiting Step, including its hook', async () => {
  const world = await createWorld([]);
  onTestFinished(() => world.close());
  const read = () => {
    const status = inspectEntities(world).status;
    const attached = startRecording(world);
    expect(attached.status).toBe(status);
    if (attached.status === 'ok') {
      attached.value.detach();
    }
    expect(inspectChanges(world).status).toBe(status);
    expect(inspectClocks(world).status).toBe(status);
    expect(inspectSchedules(world, [], 'caller').status).toBe(status);
    return status;
  };
  const loop = createFrameLoop(world, [
    {
      name: 'frame',
      run: () => {
        expect(read()).toBe('busy');
      }
    }
  ]);
  loop.frame();
  expect(read()).toBe('ok');
  const engine = createEngine(world.store, undefined, {
    onStep: () => {
      expect(read()).toBe('busy');
    }
  });
  const gate = Promise.withResolvers<void>();
  const step = engine.step(async () => {
    await gate.promise;
    return read();
  });
  expect(read()).toBe('busy');
  gate.resolve();
  expect(await step).toMatchObject({ ok: true, output: { result: 'busy' } });
  expect(read()).toBe('ok');
});
