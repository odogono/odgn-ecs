import { describe, expect, onTestFinished, test } from 'bun:test';

import { defineComponent, s } from '../../component';
import { createEngine } from '../../engine';
import { startRecording, type RecordingOptions } from '../../inspect';
import { createFrameLoop } from '../../loop';
import {
  armSystems,
  begin,
  closeStore,
  commit,
  component,
  createEntity,
  define,
  get,
  openStore,
  put,
  release,
  rollback,
  runSystem,
  type Store
} from '../../store';
import { createWorld } from '../../world';
import {
  portableBackend,
  type CorpusBackend,
  type PortableBackendOptions
} from './backends';

const record = (store: Store, options: RecordingOptions = {}) => {
  const started = startRecording(store, { systems: true, ...options });
  if (started.status !== 'ok') {
    throw new Error('busy');
  }
  return started.value;
};

export const systemRecordingCases = (backend: CorpusBackend) => {
  const setup = async (options?: PortableBackendOptions) => {
    const store = options
      ? openStore(
          portableBackend((await backend.worldOptions()).backend, options)
        )
      : await backend.open();
    onTestFinished(() => closeStore(store));
    define(store, component('hp', [{ name: 'v', type: 'int' }]));
    const id = createEntity(store);
    return { id, store };
  };

  describe(`${backend.name} System recording`, () => {
    test('direct calls keep entry order, even when an outer System throws after a committed write', async () => {
      const { id, store } = await setup();
      const history = record(store, { maxMatchedIds: 1 });
      const failure = new Error('original');
      const inner = {
        every: 1,
        name: 'inner',
        run: () => put(store, id, 'hp', { v: 1 })
      };
      const outer = {
        every: 1,
        name: 'outer',
        run: () => {
          runSystem(store, inner, 99, null);
          throw failure;
        }
      };
      expect(() => runSystem(store, outer, 7, null)).toThrow(failure);
      const { records } = history.read();
      expect(records).toMatchObject([
        {
          at: 7,
          context: null,
          matched: 1,
          matches: [{ id }],
          name: 'outer',
          sequence: 1,
          timeSource: 'caller',
          transactional: false,
          type: 'system'
        },
        { name: 'inner', sequence: 2, type: 'system' },
        { commit: 1, data: { v: 1 }, type: 'change' },
        { execution: 2, outcome: 'returned', type: 'outcome' },
        { execution: 1, outcome: 'threw', type: 'outcome' }
      ]);
      const first = records[0]!;
      if (first.type !== 'system') {
        throw new Error('missing start');
      }
      first.matches![0]!.id = 42;
      expect(history.read().records[0]).toMatchObject({ matches: [{ id }] });
    });

    test('direct results preserve Promise identity and never subscribe or inspect thenables', async () => {
      const { store } = await setup();
      const history = record(store);
      const failure = new Error('rejected');
      const rejected = Promise.reject(failure);
      let reads = 0;
      Object.defineProperty(rejected, 'then', {
        get() {
          reads++;
          throw new Error('observed');
        }
      });
      const direct = <R>(result: R) =>
        runSystem(
          store,
          { every: 1, name: 'direct', run: () => result },
          1,
          null
        );
      expect(direct(rejected)).toBe(rejected);
      let caught;
      try {
        await rejected;
      } catch (error) {
        caught = error;
      }
      expect(caught).toBe(failure);
      const thenable = {
        get then() {
          reads++;
          throw new Error('observed');
        }
      };
      expect(direct(thenable)).toBe(thenable);
      expect(reads).toBe(0);
      const { records } = history.read();
      expect(records[1]).toMatchObject({ outcome: 'returned', promise: true });
      expect(records[3]).not.toHaveProperty('promise');
    });

    test('scheduled Steps await rejections and link only the successful retry to the change', async () => {
      const { id, store } = await setup();
      let failed = false;
      const gate = Promise.withResolvers<void>();
      const system = {
        every: 5,
        name: 'regen',
        run: async () => {
          put(store, id, 'hp', { v: 2 });
          await gate.promise;
          if (!failed) {
            failed = true;
            throw new Error('retry');
          }
        }
      };
      armSystems(store, [system], 0);
      const engine = createEngine(store, undefined, { systems: [system] });
      const history = record(store);
      const advance = engine.advance(5);
      expect(history.read().records).toMatchObject([
        {
          at: 5,
          context: { at: 5, attempt: 1, type: 'step' },
          timeSource: 'engine',
          type: 'system'
        }
      ]);
      gate.resolve();
      await advance;
      expect(get(store, id, 'hp')).toBeUndefined();
      await engine.advance(5);
      expect(history.read({ after: 1 }).records).toMatchObject([
        { execution: 1, outcome: 'rejected', type: 'outcome' },
        {
          commit: null,
          execution: 1,
          outcome: 'rolled_back',
          type: 'transaction'
        },
        {
          context: { at: 5, attempt: 2, type: 'step' },
          sequence: 4,
          type: 'system'
        },
        { execution: 4, outcome: 'fulfilled', type: 'outcome' },
        { commit: 1, type: 'change' },
        { commit: 1, execution: 4, outcome: 'committed', type: 'transaction' }
      ]);
    });

    test('a successful direct System inside a failed Step retains its caller time', async () => {
      const { store } = await setup();
      const history = record(store);
      const engine = createEngine(store);
      await engine.step(
        () => {
          runSystem(
            store,
            { every: 1, name: 'direct', run: () => 42 },
            123,
            null
          );
          throw new Error('later failure');
        },
        { at: 25 }
      );
      expect(history.read().records).toMatchObject([
        {
          at: 123,
          context: { at: 25, attempt: 1, type: 'step' },
          timeSource: 'caller',
          type: 'system'
        },
        { outcome: 'returned', type: 'outcome' },
        { outcome: 'rolled_back', type: 'transaction' }
      ]);
    });

    test('a Frame name accessor runs only for normal timing, after the callback', async () => {
      const world = await createWorld([], await backend.worldOptions());
      onTestFinished(() => world.close());
      const history = record(world.store);
      const calls: string[] = [];
      const loop = createFrameLoop(world, [
        {
          get name() {
            calls.push('name');
            return 'frame';
          },
          run: () => calls.push('run')
        }
      ]);
      loop.frame();
      expect(calls).toEqual(['run', 'name']);
      expect(history.read().records[0]).toMatchObject({
        omitted: ['name'],
        type: 'system'
      });
    });

    test('a failed Frame and its retry have distinct attempts and one shared change for two Systems', async () => {
      const hp = defineComponent({ id: 'hp', schema: { v: s.int() } });
      const world = await createWorld([hp], await backend.worldOptions());
      onTestFinished(() => world.close());
      const entity = world.create({ hp: { v: 0 } });
      world.flush();
      const history = record(world.store);
      let fail = true;
      const loop = createFrameLoop(
        world,
        [
          {
            name: 'one',
            run: () => {
              entity.hp.v = 1;
            }
          },
          {
            name: 'two',
            run: () => {
              entity.hp.v = 2;
              if (fail) {
                throw new Error('undo');
              }
            }
          }
        ],
        { frameMs: 2.5 }
      );
      expect(() => loop.frame()).toThrow('undo');
      fail = false;
      loop.frame();
      const rows = history.read().records;
      expect(rows.filter(r => r.type === 'system')).toMatchObject(
        [1, 1, 2, 2].map((attempt, i) => ({
          at: 2.5,
          context: { at: 2.5, attempt, type: 'frame' },
          matched: null,
          name: i % 2 ? 'two' : 'one',
          timeSource: 'frame'
        }))
      );
      expect(rows.filter(r => r.type === 'change')).toMatchObject([
        { commit: 1, data: { v: 2 } }
      ]);
      expect(rows.filter(r => r.type === 'transaction')).toMatchObject([
        { execution: 1, outcome: 'rolled_back' },
        { execution: 3, outcome: 'rolled_back' },
        { commit: 1, execution: 7, outcome: 'committed' },
        { commit: 1, execution: 9, outcome: 'committed' }
      ]);
      expect(rows[3]).toMatchObject({ execution: 3, outcome: 'threw' });
    });

    test('a missing savepoint does not resolve an open transaction', async () => {
      const { store } = await setup();
      const history = record(store);
      begin(store);
      runSystem(store, { every: 1, name: 'tick', run: () => 42 }, 1, null);
      expect(() => release(store, 'missing')).toThrow();
      commit(store);
      expect(history.read({ after: 2 }).records).toEqual([
        {
          commit: null,
          execution: 1,
          outcome: 'committed',
          sequence: 3,
          type: 'transaction'
        }
      ]);
    });

    test('a match capture fault preserves the Host result and the other recorder', async () => {
      const { id, store } = await setup();
      const broken = record(store, { maxMatchedIds: 1 });
      const healthy = record(store, { maxMatchedIds: 1 });
      put(store, id, 'hp', { v: 1 });
      const generation = store.transactions.generation;
      store.transactions.generation = () => {
        store.transactions.generation = generation;
        throw new TypeError('capture fault');
      };
      expect(
        runSystem(store, { every: 1, name: 'tick', run: () => 42 }, 1, null)
      ).toBe(42);
      expect(broken.read()).toMatchObject({
        error: 'capture_failed',
        errorKind: 'TypeError',
        latest: 1,
        records: [{ type: 'change' }],
        status: 'failed'
      });
      expect(healthy.read({ after: 1 })).toMatchObject({
        latest: 3,
        records: [
          { matches: [{ id }], type: 'system' },
          { outcome: 'returned' }
        ],
        status: 'active'
      });
    });

    test('retrying an open commit resolves the original execution without repeating it', async () => {
      let attempts = 0;
      const { id, store } = await setup({
        onCommit: finish => {
          if (++attempts === 1) {
            throw new Error('unconfirmed');
          }
          finish();
        }
      });
      const history = record(store);
      begin(store);
      runSystem(
        store,
        { every: 1, name: 'hit', run: () => put(store, id, 'hp', { v: 1 }) },
        1,
        null
      );
      expect(() => commit(store)).toThrow('unconfirmed');
      expect(history.read().latest).toBe(3);
      commit(store);
      expect(history.read({ after: 2 }).records).toMatchObject([
        { commit: null, execution: 1, outcome: 'unknown', type: 'transaction' },
        { commit: 1, data: { v: 1 }, type: 'change' },
        { commit: 1, execution: 1, outcome: 'committed', type: 'transaction' }
      ]);
    });

    test('an unconfirmed commit never publishes a successful transaction or change', async () => {
      const { id, store } = await setup({
        onCommit: finish => {
          finish();
          throw new Error('lost');
        }
      });
      const history = record(store);
      begin(store);
      runSystem(
        store,
        { every: 1, name: 'hit', run: () => put(store, id, 'hp', { v: 1 }) },
        1,
        null
      );
      expect(() => commit(store)).toThrow('lost');
      expect(history.read({ after: 1 }).records).toMatchObject([
        { execution: 1, outcome: 'returned', type: 'outcome' },
        { commit: null, execution: 1, outcome: 'unknown', type: 'transaction' }
      ]);
    });

    test('different recorder budgets stay independent, detach stops an in-flight execution', async () => {
      const { store } = await setup();
      const short = record(store, { maxBytes: 6, maxMatchedIds: 1 });
      const early = record(store);
      begin(store);
      runSystem(
        store,
        { every: 1, name: 'tick', run: () => early.detach() },
        0,
        null
      );
      rollback(store);
      expect(short.read()).toMatchObject({
        bytes: 6,
        latest: 3,
        records: [
          { name: 'tick', omitted: ['matches'] },
          { outcome: 'returned' },
          { outcome: 'rolled_back' }
        ]
      });
      expect(early.read()).toMatchObject({
        latest: 1,
        records: [{ name: 'tick' }],
        status: 'detached'
      });
      expect(() => record(store, { maxMatchedIds: -1 })).toThrow(TypeError);
      expect(() => startRecording(store, { maxMatchedIds: 1 })).toThrow(
        TypeError
      );
    });
  });
};
