import { expect, onTestFinished, test } from 'bun:test';

import { portableBackend } from '../../__test__/support/backends';
import { defineComponent, s } from '../../component';
import { createEngine } from '../../engine';
import { createFrameLoop } from '../../loop';
import {
  begin,
  closeStore,
  commit,
  component,
  createEntity,
  define,
  forkWorld,
  get,
  memoryBackend,
  openStore,
  put,
  release,
  restoreWorld,
  rollback,
  runSystem,
  savepoint,
  snapshotWorld,
  takeChanges
} from '../../store';
import { createWorld } from '../../world';
import { startRecording, type Inspection } from '../index';

const ok = <T>(result: Inspection<T>) => {
  if (result.status !== 'ok') {
    throw new Error('unexpected busy Recording');
  }
  return result.value;
};

const info = defineComponent({
  id: 'info',
  schema: { tags: s.json<string[]>() }
});

test('pending writes wait for flush and nested history stays detached after closure', async () => {
  const world = await createWorld([info]);
  const a = world.create({ info: { tags: ['one'] } });
  const history = ok(startRecording(world, { previous: true }));
  expect(history.read().records).toEqual([]);
  expect(takeChanges(world.store)).toEqual([]);
  world.flush();
  a.info.tags = ['two'];
  world.flush();
  const copy = history.read().records[1]!;
  (copy.data!.tags as string[]).push('bad');
  (copy.previous!.data!.tags as string[]).push('bad');
  expect(a.info.tags).toEqual(['two']);
  expect(takeChanges(world.store)).toEqual([
    [a.id, 'info', 'added', { tags: ['two'] }]
  ]);
  await world.close();
  expect(history.read({ after: 1 })).toMatchObject({
    records: [
      {
        data: { tags: ['two'] },
        previous: { data: { tags: ['one'] } }
      }
    ],
    status: 'detached'
  });
});

test('a recorder read fault cannot replace a System error or stop another recorder', () => {
  const store = openStore();
  onTestFinished(() => closeStore(store));
  define(store, component('hp', [{ name: 'v', type: 'int' }]));
  const id = createEntity(store);
  const broken = ok(startRecording(store));
  const healthy = ok(startRecording(store));
  put(store, id, 'hp', { v: 1 });
  const failure = new Error('System failed');
  const select = store.backend.select;
  let error;
  try {
    runSystem(
      store,
      {
        every: 1,
        name: 'hit',
        run: () => {
          store.backend.select = () => {
            store.backend.select = select;
            throw new TypeError('capture fault');
          };
          put(store, id, 'hp', { v: 2 });
          throw failure;
        }
      },
      10,
      null
    );
  } catch (error_) {
    error = error_;
  }
  expect(error).toBe(failure);
  expect(broken.read()).toMatchObject({
    error: 'capture_failed',
    errorKind: 'TypeError',
    latest: 1,
    records: [{ data: { v: 1 } }],
    status: 'failed'
  });
  expect(healthy.read({ after: 1 })).toMatchObject({
    latest: 2,
    records: [{ data: { v: 2 } }],
    status: 'active'
  });
  expect(get(store, id, 'hp')).toEqual({ v: 2 });
});

test('an unsuccessful transfer rolls back recording state and a successful retry detaches', () => {
  const source = openStore();
  const target = openStore();
  onTestFinished(() => {
    closeStore(source);
    closeStore(target);
  });
  define(source, component('hp', [{ name: 'v', type: 'int' }]));
  put(source, createEntity(source), 'hp', { v: 1 });
  const recording = ok(startRecording(target));
  const snap = snapshotWorld(source);
  expect(() => forkWorld({ ...snap, entities: [] }, target)).toThrow();
  expect(recording.read().status).toBe('active');
  restoreWorld(snap, target, { writerGeneration: 1 });
  expect(recording.read()).toMatchObject({ records: [], status: 'detached' });
});

test('retrying a failed Frame and Step records only successful work and preserves Host results', async () => {
  const run = async (enabled: boolean) => {
    const world = await createWorld([info]);
    onTestFinished(() => world.close());
    const entity = world.create({ info: { tags: [] } });
    world.flush();
    const recording = enabled
      ? ok(startRecording(world, { systems: true }))
      : undefined;
    const order: string[] = [];
    let fail = true;
    const loop = createFrameLoop(
      world,
      [
        {
          name: 'first',
          run: () => {
            order.push('first');
            entity.info.tags = ['first'];
          }
        },
        {
          name: 'second',
          run: () => {
            order.push('second');
            entity.info.tags = ['second'];
            if (fail) {
              throw new Error('fail');
            }
          }
        }
      ],
      { discardEvery: 1, frameMs: 5 }
    );
    expect(() => loop.frame()).toThrow('fail');
    expect(world.time).toBe(0);
    fail = false;
    loop.frame();
    const engine = createEngine(world.store);
    const step = (reject: boolean) =>
      engine.step(
        async () => {
          order.push('step');
          put(world.store, entity.id, 'info', {
            tags: [reject ? 'failed' : 'ok']
          });
          if (reject) {
            throw new Error('retry');
          }
          return 42;
        },
        { at: 25 }
      );
    expect((await step(true)).ok).toBe(false);
    const result = await step(false);
    if (recording) {
      expect(
        recording
          .read()
          .records.filter(r => r.type === 'change')
          .map(r => r.data?.tags)
      ).toEqual([['second'], ['ok']]);
    }
    return {
      changes: takeChanges(world.store),
      now: engine.worldTime,
      order,
      pending: world.dirtyEntities.size,
      result,
      stored: get(world.store, entity.id, 'info'),
      time: world.time
    };
  };
  expect(await run(true)).toEqual(await run(false));
});

test('validate limits and count JSON payload bytes in UTF-8', () => {
  const store = openStore();
  onTestFinished(() => closeStore(store));
  expect(() => startRecording(store, { maxRecords: 0 })).toThrow(TypeError);
  expect(() => startRecording(store, { maxBytes: -1 })).toThrow(TypeError);
  define(store, component('label', [{ name: 'v', type: 'string' }]));
  const record = ok(startRecording(store, { maxBytes: 10 }));
  const id = createEntity(store);
  put(store, id, 'label', { v: 'é' });
  expect(record.read().bytes).toBe(10);
  put(store, id, 'label', { v: '😃' });
  expect(record.read({ after: 1 }).records[0]!.omitted).toEqual(['data']);
  expect(record.read({ limit: 0 }).records).toEqual([]);
  expect(() => record.read({ after: -1 })).toThrow(TypeError);
});

test('rejected and unconfirmed commits cannot leak into later records', () => {
  let attempt = 0;
  const store = openStore(
    portableBackend(memoryBackend(), {
      onCommit: finish => {
        if (++attempt === 1) {
          throw new Error('rejected');
        }
        finish();
        if (attempt === 2) {
          throw new Error('unconfirmed');
        }
      }
    })
  );
  onTestFinished(() => closeStore(store));
  define(store, component('hp', [{ name: 'v', type: 'int' }]));
  const id = createEntity(store);
  const history = ok(startRecording(store, { previous: true }));
  begin(store);
  put(store, id, 'hp', { v: 1 });
  expect(() => commit(store)).toThrow('rejected');
  rollback(store);
  begin(store);
  put(store, id, 'hp', { v: 2 });
  expect(() => commit(store)).toThrow('unconfirmed');
  expect(history.read().records).toEqual([]);
  put(store, id, 'hp', { v: 3 });
  begin(store);
  put(store, id, 'hp', { v: 4 });
  commit(store);
  expect(history.read()).toMatchObject({
    latest: 2,
    records: [
      { commit: 1, data: { v: 3 }, previous: { data: { v: 2 } } },
      { commit: 2, data: { v: 4 }, previous: { data: { v: 3 } } }
    ],
    status: 'active'
  });
});

test('recording never reads a nested Host getter a second time', () => {
  const store = openStore();
  onTestFinished(() => closeStore(store));
  define(store, component('info', [{ name: 'tags', type: 'json' }]));
  const id = createEntity(store);
  put(store, id, 'info', { tags: { n: 0 } });
  const recording = ok(startRecording(store));
  let reads = 0;
  put(store, id, 'info', {
    tags: {
      get n() {
        return ++reads;
      }
    }
  });
  expect(reads).toBe(1);
  expect(get(store, id, 'info')).toEqual({ tags: { n: 1 } });
  expect(recording.read().records[0]?.data).toEqual({ tags: { n: 1 } });
});

test('an idle memory commit leaves recorders active', () => {
  const store = openStore();
  onTestFinished(() => closeStore(store));
  define(store, component('hp', [{ name: 'v', type: 'int' }]));
  const id = createEntity(store);
  const history = ok(startRecording(store));
  commit(store);
  put(store, id, 'hp', { v: 1 });
  expect(history.read()).toMatchObject({
    latest: 1,
    records: [{ commit: 1, data: { v: 1 } }],
    status: 'active'
  });
});

test('losing the outer transaction on release drops all tentative changes', () => {
  const store = openStore();
  onTestFinished(() => closeStore(store));
  define(store, component('hp', [{ name: 'v', type: 'int' }]));
  const id = createEntity(store);
  const history = ok(startRecording(store));
  begin(store);
  put(store, id, 'hp', { v: 1 });
  savepoint(store, 'inner');
  put(store, id, 'hp', { v: 2 });
  store.backend.release = () => {
    store.backend.rollback();
    throw new Error('lost transaction');
  };
  expect(() => release(store, 'inner')).toThrow('lost transaction');
  put(store, id, 'hp', { v: 3 });
  expect(history.read()).toMatchObject({
    latest: 1,
    records: [{ commit: 1, data: { v: 3 }, kind: 'added' }],
    status: 'active'
  });
});

test('recorders detach before close even when the backend throws', () => {
  const store = openStore();
  define(store, component('hp', [{ name: 'v', type: 'int' }]));
  const history = ok(startRecording(store));
  put(store, createEntity(store), 'hp', { v: 1 });
  const close = store.backend.close;
  store.backend.close = () => {
    close();
    throw new Error('close failed');
  };
  expect(() => closeStore(store)).toThrow('close failed');
  expect(history.read()).toMatchObject({
    records: [{ data: { v: 1 } }],
    status: 'detached'
  });
});
