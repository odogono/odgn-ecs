import { describe, expect, onTestFinished, test } from 'bun:test';

import {
  createWorld,
  createEntity as createWorldEntity,
  defineComponent,
  s,
  subscribeQuery,
  type QueryDelta,
  type QuerySubscriptionItem
} from '../../index';
import type { StoreBackend } from '../backend';
import { identity } from '../identity';
import {
  begin,
  closeStore,
  commit,
  component,
  createEntity,
  define,
  deleteEntity,
  ensureEntity,
  forkWorld,
  memoryBackend,
  openStore,
  put,
  release,
  remove,
  restoreWorld,
  rollback,
  rollbackTo,
  savepoint,
  select,
  snapshotWorld,
  takeChanges,
  type Store
} from '../index';

const applyDelta = (
  client: readonly QuerySubscriptionItem[],
  delta: QueryDelta
): QuerySubscriptionItem[] => {
  const removeKeys = new Set<string>([
    ...delta.left.map(x => `${x.id}:${x.lifetime}`),
    ...delta.moved.map(x => `${x.id}:${x.lifetime}`)
  ]);
  const movedSet = new Set(delta.moved.map(x => `${x.id}:${x.lifetime}`));
  const movedItems = new Map<string, QuerySubscriptionItem>();
  const kept: QuerySubscriptionItem[] = [];

  for (const item of client) {
    const key = `${item.id}:${item.lifetime}`;
    if (removeKeys.has(key)) {
      if (movedSet.has(key)) {
        movedItems.set(key, structuredClone(item));
      }
    } else {
      kept.push(structuredClone(item));
    }
  }

  const inserts: { index: number; item: QuerySubscriptionItem }[] = [
    ...delta.entered.map(e => ({
      index: e.index,
      item: {
        components: structuredClone(e.components),
        id: e.id,
        lifetime: e.lifetime
      }
    })),
    ...delta.moved.map(m => ({
      index: m.index,
      item: movedItems.get(`${m.id}:${m.lifetime}`)!
    }))
  ].sort((a, b) => a.index - b.index);

  for (const { index, item } of inserts) {
    kept.splice(index, 0, item);
  }

  const byKey = new Map(kept.map(it => [`${it.id}:${it.lifetime}`, it]));
  for (const u of delta.updated) {
    const target = byKey.get(`${u.id}:${u.lifetime}`)!;
    for (const [comp, val] of Object.entries(u.components)) {
      if (val === null) {
        delete target.components[comp];
      } else {
        target.components[comp] = structuredClone(val);
      }
    }
  }
  return kept;
};

describe('Query subscriptions (TypeScript specifics)', () => {
  test('World pending writes and failed flushes never publish until flush commits', async () => {
    const Pos = defineComponent({
      id: 'pos',
      schema: { x: s.number(), y: s.number() }
    });
    const Unique = defineComponent({
      id: 'uniq',
      schema: { code: s.string().unique() }
    });
    const Guard = defineComponent({
      id: 'guard',
      schema: { target: s.entityId().onDelete('restrict') }
    });

    const world = await createWorld([Pos, Unique, Guard]);
    onTestFinished(() => world.close());

    const a = createWorldEntity(world, {
      pos: { x: 1, y: 2 },
      uniq: { code: 'A' }
    });
    const b = createWorldEntity(world, {
      guard: { target: a.id },
      pos: { x: 3, y: 4 },
      uniq: { code: 'B' }
    });
    world.flush();

    const subRes = subscribeQuery(world, {
      orderBy: [['pos', 'x', 'asc']],
      select: ['pos', 'uniq'],
      with: ['pos']
    });
    expect(subRes.status).toBe('ok');
    if (subRes.status !== 'ok') {
      return;
    }
    const { items, subscription } = subRes;
    expect(items.map(i => i.id)).toEqual([a.id, b.id]);

    // Pending proxy write and pending delete stay invisible before flush
    a.pos.x = 50;
    world.delete(a);
    const beforeFlush = subscription.pull();
    expect(beforeFlush).toEqual({
      delta: { entered: [], left: [], moved: [], updated: [] },
      status: 'ok'
    });

    // Failed flush (restrict reference prevents deleting `a`) publishes nothing
    expect(() => world.flush()).toThrow();
    const afterFailedFlush = subscription.pull();
    expect(afterFailedFlush).toEqual({
      delta: { entered: [], left: [], moved: [], updated: [] },
      status: 'ok'
    });

    // Remove the blocking reference on `b` (via direct delete of `b` first) and retry flush
    world.entitiesToDelete.delete(a.id);
    world.delete(b);
    world.flush();
    world.delete(a);
    world.flush();
    const afterSuccess = subscription.pull();
    expect(afterSuccess.status).toBe('ok');
    if (afterSuccess.status === 'ok') {
      expect(afterSuccess.delta.left.map(x => x.id)).toEqual([a.id, b.id]);
      expect(afterSuccess.delta.entered).toEqual([]);
    }

    // Pending unique violation on flush also rolls back without publishing
    const c = createWorldEntity(world, {
      pos: { x: 10, y: 10 },
      uniq: { code: 'DUP' }
    });
    const d = createWorldEntity(world, {
      pos: { x: 20, y: 20 },
      uniq: { code: 'DUP' }
    });
    expect(() => world.flush()).toThrow();
    expect(subscription.pull()).toEqual({
      delta: { entered: [], left: [], moved: [], updated: [] },
      status: 'ok'
    });
    d.uniq.code = 'OK';
    world.flush();
    const finalPull = subscription.pull();
    expect(finalPull.status).toBe('ok');
    if (finalPull.status === 'ok') {
      expect(finalPull.delta.entered.map(e => e.id)).toEqual([c.id, d.id]);
    }
  });

  test('Restore and Fork transition active subscriptions to world_replaced; failed replacement leaves active', () => {
    const src = openStore();
    const dst = openStore();
    onTestFinished(() => {
      closeStore(src);
      closeStore(dst);
    });

    const hp = component('hp', [{ name: 'v', type: 'int' }]);
    define(src, hp);
    const e1 = createEntity(src);
    put(src, e1, 'hp', { v: 42 });
    const snap = snapshotWorld(src);

    // Destination is empty; subscribe before Restore
    const subRes = subscribeQuery(dst, { select: ['hp'], with: ['hp'] });
    expect(subRes.status).toBe('ok');
    if (subRes.status !== 'ok') {
      return;
    }
    const sub = subRes.subscription;

    // Failed Restore (invalid writerGeneration) leaves subscription active
    expect(() => restoreWorld(snap, dst, { writerGeneration: 0 })).toThrow();
    expect(sub.status).toBe('active');
    expect(sub.pull()).toEqual({
      delta: { entered: [], left: [], moved: [], updated: [] },
      status: 'ok'
    });

    // Successful Restore transitions to resync_required('world_replaced')
    restoreWorld(snap, dst, { writerGeneration: 1 });
    expect(sub.status).toBe('resync_required');
    expect(sub.pull()).toEqual({
      reason: 'world_replaced',
      status: 'resync_required'
    });

    // Explicit resync picks up restored entities
    const resynced = sub.resync();
    expect(resynced.status).toBe('ok');
    if (resynced.status === 'ok') {
      expect(resynced.items.length).toBe(1);
      expect(resynced.items[0]!.id).toBe(e1);
      expect(resynced.items[0]!.components).toEqual({ hp: { v: 42 } });
    }

    // Fork into a fresh destination with an active subscription
    const dst2 = openStore();
    onTestFinished(() => closeStore(dst2));
    const subRes2 = subscribeQuery(dst2, { select: ['hp'], with: ['hp'] });
    expect(subRes2.status).toBe('ok');
    if (subRes2.status !== 'ok') {
      return;
    }
    forkWorld(snap, dst2);
    expect(subRes2.subscription.pull()).toEqual({
      reason: 'world_replaced',
      status: 'resync_required'
    });
  });

  test('Store close disposes active and resync_required subscriptions', () => {
    const store = openStore();
    define(store, component('hp', [{ name: 'v', type: 'int' }]));
    const a = createEntity(store);
    const b = createEntity(store);
    put(store, a, 'hp', { v: 1 });
    put(store, b, 'hp', { v: 2 });

    const sActive = subscribeQuery(store, { select: ['hp'], with: ['hp'] });
    const sOverflow = subscribeQuery(store, {
      maxChanges: 1,
      select: ['hp'],
      with: ['hp']
    });
    expect(sActive.status).toBe('ok');
    expect(sOverflow.status).toBe('ok');
    if (sActive.status !== 'ok' || sOverflow.status !== 'ok') {
      return;
    }
    put(store, a, 'hp', { v: 10 });
    put(store, b, 'hp', { v: 20 });
    expect(sOverflow.subscription.status).toBe('resync_required');

    closeStore(store);
    expect(sActive.subscription.status).toBe('disposed');
    expect(sActive.subscription.pull()).toEqual({ status: 'disposed' });
    expect(sActive.subscription.resync()).toEqual({ status: 'disposed' });
    expect(sOverflow.subscription.status).toBe('disposed');
    expect(sOverflow.subscription.pull()).toEqual({ status: 'disposed' });
  });

  test('unconfirmed commit transitions to unconfirmed_commit only if backend ended transaction', () => {
    const inner = memoryBackend();
    let mode: 'none' | 'drop' | 'keep' = 'none';
    const backend: StoreBackend = {
      ...inner,
      commit() {
        if (mode === 'keep') {
          mode = 'none';
          throw new Error('transient commit error');
        }
        if (mode === 'drop') {
          mode = 'none';
          inner.commit();
          throw new Error('lost commit acknowledgement');
        }
        inner.commit();
      }
    };

    const store = openStore(backend);
    onTestFinished(() => closeStore(store));
    define(store, component('hp', [{ name: 'v', type: 'int' }]));
    const e1 = createEntity(store);
    put(store, e1, 'hp', { v: 10 });

    const subRes = subscribeQuery(store, { select: ['hp'], with: ['hp'] });
    expect(subRes.status).toBe('ok');
    if (subRes.status !== 'ok') {
      return;
    }
    const sub = subRes.subscription;

    // Failure leaving transaction open allows retry and publishes on retry commit
    begin(store);
    put(store, e1, 'hp', { v: 20 });
    mode = 'keep';
    expect(() => commit(store)).toThrow('transient commit error');
    expect(sub.status).toBe('active');
    commit(store);
    const retryPull = sub.pull();
    expect(retryPull.status).toBe('ok');
    if (retryPull.status === 'ok') {
      expect(retryPull.delta.updated[0]!.components).toEqual({
        hp: { v: 20 }
      });
    }

    // Failure where backend ended transaction transitions to unconfirmed_commit
    begin(store);
    put(store, e1, 'hp', { v: 30 });
    mode = 'drop';
    expect(() => commit(store)).toThrow('lost commit acknowledgement');
    expect(sub.pull()).toEqual({
      reason: 'unconfirmed_commit',
      status: 'resync_required'
    });
    const resynced = sub.resync();
    expect(resynced.status).toBe('ok');
    if (resynced.status === 'ok') {
      expect(resynced.items[0]!.components).toEqual({ hp: { v: 30 } });
    }
  });

  test('returned items and deltas are detached from Store and subscription baseline', () => {
    const store = openStore();
    onTestFinished(() => closeStore(store));
    define(store, component('meta', [{ name: 'data', type: 'json' }]));
    const e = createEntity(store);
    put(store, e, 'meta', { data: { nested: [1, 2] } });

    const subRes = subscribeQuery(store, { select: ['meta'], with: ['meta'] });
    expect(subRes.status).toBe('ok');
    if (subRes.status !== 'ok') {
      return;
    }
    (
      subRes.items[0]!.components.meta!.data as { nested: number[] }
    ).nested.push(999);

    // Writing same original value still coalesces as unchanged
    put(store, e, 'meta', { data: { nested: [1, 2] } });
    expect(subRes.subscription.pull()).toEqual({
      delta: { entered: [], left: [], moved: [], updated: [] },
      status: 'ok'
    });
  });

  test('internal subscription fault isolates only the affected handle', () => {
    const store = openStore();
    onTestFinished(() => closeStore(store));
    define(store, component('hp', [{ name: 'v', type: 'int' }]));
    const e = createEntity(store);
    put(store, e, 'hp', { v: 1 });

    const healthy = subscribeQuery(store, { select: ['hp'], with: ['hp'] });
    const failing = subscribeQuery(store, { select: ['hp'], with: ['hp'] });
    expect(healthy.status).toBe('ok');
    expect(failing.status).toBe('ok');
    if (healthy.status !== 'ok' || failing.status !== 'ok') {
      return;
    }

    // Inject a fault into the second subscription's hook
    const hooks = (
      store.transactions as unknown as {
        subscriptions: Set<{ write: unknown }>;
      }
    ).subscriptions;
    const secondHook = [...hooks][1]!;
    secondHook.write = () => {
      throw new RangeError('boom');
    };

    // Gameplay commit succeeds and sibling subscription still receives update
    put(store, e, 'hp', { v: 99 });
    expect(failing.subscription.status).toBe('failed');
    expect(failing.subscription.pull()).toEqual({
      error: 'subscription_failed',
      errorKind: 'RangeError',
      status: 'failed'
    });
    expect(failing.subscription.resync()).toEqual({
      error: 'subscription_failed',
      errorKind: 'RangeError',
      status: 'failed'
    });

    const healthyPull = healthy.subscription.pull();
    expect(healthyPull.status).toBe('ok');
    if (healthyPull.status === 'ok') {
      expect(healthyPull.delta.updated[0]!.components).toEqual({
        hp: { v: 99 }
      });
    }
  });

  test('failed resync preserves existing baseline and queued updates', () => {
    const inner = memoryBackend();
    let failSelect = false;
    const backend: StoreBackend = {
      ...inner,
      select(q, selected) {
        if (failSelect) {
          failSelect = false;
          throw new Error('transient select error');
        }
        return inner.select(q, selected);
      }
    };

    const store = openStore(backend);
    onTestFinished(() => closeStore(store));
    define(store, component('hp', [{ name: 'v', type: 'int' }]));
    const e1 = createEntity(store);
    put(store, e1, 'hp', { v: 10 });

    const subRes = subscribeQuery(store, { select: ['hp'], with: ['hp'] });
    expect(subRes.status).toBe('ok');
    if (subRes.status !== 'ok') {
      return;
    }
    const sub = subRes.subscription;

    put(store, e1, 'hp', { v: 20 });
    failSelect = true;
    expect(() => sub.resync()).toThrow('transient select error');
    expect(sub.status).toBe('active');

    // Queued update must still be delivered on pull (not silently lost)
    const pulled = sub.pull();
    expect(pulled.status).toBe('ok');
    if (pulled.status === 'ok') {
      expect(pulled.delta.updated.length).toBe(1);
      expect(pulled.delta.updated[0]!.id).toBe(e1);
      expect(pulled.delta.updated[0]!.components).toEqual({ hp: { v: 20 } });
    }
  });

  test('caller mutations to query arrays and nested operands do not alter a fixed subscription', () => {
    const store = openStore();
    onTestFinished(() => closeStore(store));
    define(store, component('hp', [{ name: 'v', type: 'int' }]));
    define(store, component('other', [{ name: 'v', type: 'int' }]));

    const e1 = createEntity(store);
    const e2 = createEntity(store);
    put(store, e1, 'hp', { v: 1 });
    put(store, e2, 'other', { v: 2 });

    const withArr = ['hp'];
    const allowed = [1];
    const whereArr: ['hp', 'v', 'in', number[]][] = [
      ['hp', 'v', 'in', allowed]
    ];
    const eidsArr = [e1];
    const selectArr = ['hp'];

    const subRes = subscribeQuery(store, {
      eids: eidsArr,
      select: selectArr,
      where: whereArr,
      with: withArr
    });
    expect(subRes.status).toBe('ok');
    if (subRes.status !== 'ok') {
      return;
    }
    const sub = subRes.subscription;

    // Mutate every caller-owned array after subscribing
    withArr[0] = 'other';
    allowed.length = 0;
    whereArr.length = 0;
    eidsArr[0] = e2;
    selectArr[0] = 'other';

    // Rewriting hp = 1 must still match the original `allowed = [1]`
    put(store, e1, 'hp', { v: 1 });
    expect(sub.pull()).toEqual({
      delta: { entered: [], left: [], moved: [], updated: [] },
      status: 'ok'
    });

    // resync() must still run the original fixed query
    const resynced = sub.resync();
    expect(resynced.status).toBe('ok');
    if (resynced.status === 'ok') {
      expect(resynced.items.length).toBe(1);
      expect(resynced.items[0]!.id).toBe(e1);
      expect(resynced.items[0]!.components).toEqual({ hp: { v: 1 } });
    }
  });

  test('component names colliding with Object.prototype properties such as constructor work safely', () => {
    const store = openStore();
    onTestFinished(() => closeStore(store));
    define(store, component('constructor', [{ name: 'v', type: 'int' }]));
    define(store, component('hp', [{ name: 'v', type: 'int' }]));

    const subReq = subscribeQuery(store, {
      select: ['constructor'],
      with: ['constructor']
    });
    const subOpt = subscribeQuery(store, {
      select: ['constructor'],
      with: ['hp']
    });
    expect(subReq.status).toBe('ok');
    expect(subOpt.status).toBe('ok');
    if (subReq.status !== 'ok' || subOpt.status !== 'ok') {
      return;
    }

    // Bare entity has no `constructor` component
    const bare = createEntity(store);
    expect(subReq.subscription.pull()).toEqual({
      delta: { entered: [], left: [], moved: [], updated: [] },
      status: 'ok'
    });

    // Optional `constructor` absent on entity matching `hp` must not read Object.prototype.constructor
    put(store, bare, 'hp', { v: 5 });
    const optPull = subOpt.subscription.pull();
    expect(optPull.status).toBe('ok');
    if (optPull.status === 'ok') {
      expect(optPull.delta.entered.length).toBe(1);
      expect(optPull.delta.entered[0]!.components).toEqual({});
    }

    // Adding actual `constructor` component enters subReq and updates subOpt
    put(store, bare, 'constructor', { v: 7 });
    const reqPull = subReq.subscription.pull();
    expect(reqPull.status).toBe('ok');
    if (reqPull.status === 'ok') {
      expect(reqPull.delta.entered.length).toBe(1);
      expect(reqPull.delta.entered[0]!.components).toEqual({
        constructor: { v: 7 }
      });
    }
  });

  test('subscription read failure during cascade deletion isolates fault and lets deleteEntity succeed', () => {
    const inner = memoryBackend();
    let failSelect = false;
    const backend: StoreBackend = {
      ...inner,
      select(q, selected) {
        if (failSelect) {
          throw new Error('select failed during deletion capture');
        }
        return inner.select(q, selected);
      }
    };

    const store = openStore(backend);
    onTestFinished(() => closeStore(store));
    define(store, component('hp', [{ name: 'v', type: 'int' }]));
    define(
      store,
      component('owner', [{ name: 'v', onDelete: 'cascade', type: 'eid' }])
    );

    const parent = createEntity(store);
    const child = createEntity(store);
    put(store, parent, 'hp', { v: 10 });
    put(store, child, 'owner', { v: parent });

    const subRes = subscribeQuery(store, { select: ['hp'], with: ['hp'] });
    expect(subRes.status).toBe('ok');
    if (subRes.status !== 'ok') {
      return;
    }

    failSelect = true;
    deleteEntity(store, parent);
    failSelect = false;

    // Gameplay deletion succeeded despite subscription capture fault
    expect(inner.exists(parent)).toBe(false);
    expect(inner.exists(child)).toBe(false);
    expect(subRes.subscription.status).toBe('failed');
  });

  test('randomized stress test matches fresh query across sort ties, pagination and lifetimes', () => {
    const store = openStore();
    onTestFinished(() => closeStore(store));
    define(store, component('score', [{ name: 'v', type: 'int' }]));
    define(store, component('pos', [{ name: 'x', type: 'int' }]));
    define(store, component('tag', [{ name: 'v', type: 'string' }]));

    // Seeded deterministic PRNG (mulberry32)
    let seed = 0x12_34_56_78;
    const rand = () => {
      seed = (seed + 0x6d_2b_79_f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
    };
    const randInt = (n: number) => Math.floor(rand() * n);

    const liveIds: number[] = [];
    for (let i = 0; i < 30; i++) {
      const id = createEntity(store);
      liveIds.push(id);
      if (rand() < 0.7) {
        put(store, id, 'score', { v: randInt(8) }); // frequent ties!
      }
      if (rand() < 0.8) {
        put(store, id, 'pos', { x: randInt(100) });
      }
      if (rand() < 0.5) {
        put(store, id, 'tag', { v: `t${randInt(5)}` });
      }
    }
    takeChanges(store);

    const configs = [
      {
        orderBy: [['score', 'v', 'asc'] as const],
        select: ['score', 'pos', 'tag'],
        with: ['pos']
      },
      {
        limit: 7,
        offset: 4,
        orderBy: [
          ['score', 'v', 'desc'] as const,
          ['pos', 'x', 'asc'] as const
        ],
        select: ['score', 'pos'],
        with: ['pos']
      },
      {
        limit: 5,
        offset: 0,
        orderBy: [['score', 'v', 'asc'] as const],
        select: ['score', 'tag'],
        where: [['pos', 'x', '>=', 25] as const]
      }
    ];

    const subs = configs.map(cfg => {
      const res = subscribeQuery(store, cfg);
      if (res.status !== 'ok') {
        throw new Error('expected ok');
      }
      return { cfg, client: res.items, sub: res.subscription };
    });

    const freshOf = (s: Store, cfg: (typeof configs)[number]) => {
      const rows = select(s, cfg.select, {
        ...(cfg.orderBy ? { orderBy: cfg.orderBy } : {}),
        ...(cfg.where ? { where: cfg.where } : {}),
        ...(cfg.with ? { with: cfg.with } : {})
      });
      const offset = cfg.offset ?? 0;
      const end = cfg.limit === undefined ? rows.length : offset + cfg.limit;
      return rows.slice(offset, end).map(([id, comps]) => ({
        components: comps,
        ...identity(s, id)
      }));
    };

    for (let step = 0; step < 250; step++) {
      const useTx = rand() < 0.4;
      const doRollback = useTx && rand() < 0.25;
      if (useTx) {
        begin(store);
      }

      const txLiveIds = [...liveIds];
      const opsCount = 1 + randInt(4);
      for (let k = 0; k < opsCount; k++) {
        const roll = rand();
        if (roll < 0.15 && txLiveIds.length < 60) {
          const id = createEntity(store);
          txLiveIds.push(id);
          if (rand() < 0.8) {
            put(store, id, 'pos', { x: randInt(100) });
          }
          if (rand() < 0.7) {
            put(store, id, 'score', { v: randInt(8) });
          }
        } else if (roll < 0.25 && txLiveIds.length > 5) {
          const idx = randInt(txLiveIds.length);
          const id = txLiveIds[idx]!;
          deleteEntity(store, id);
          if (rand() < 0.4) {
            // Replacement under same numeric ID!
            ensureEntity(store, id);
            put(store, id, 'pos', { x: randInt(100) });
            put(store, id, 'score', { v: randInt(8) });
          } else {
            txLiveIds.splice(idx, 1);
          }
        } else if (txLiveIds.length > 0) {
          const id = txLiveIds[randInt(txLiveIds.length)]!;
          const cRoll = rand();
          if (cRoll < 0.4) {
            put(store, id, 'score', { v: rand() < 0.15 ? null : randInt(8) });
          } else if (cRoll < 0.7) {
            put(store, id, 'pos', { x: randInt(100) });
          } else if (cRoll < 0.85) {
            if (rand() < 0.5) {
              put(store, id, 'tag', { v: `t${randInt(5)}` });
            } else {
              remove(store, id, 'tag');
            }
          } else {
            remove(store, id, 'pos');
          }
        }
      }

      if (useTx) {
        if (doRollback) {
          rollback(store);
        } else if (rand() < 0.3) {
          savepoint(store, 'sp');
          if (txLiveIds.length > 0) {
            put(store, txLiveIds[0]!, 'pos', { x: 999 });
          }
          if (rand() < 0.5) {
            rollbackTo(store, 'sp');
          } else {
            release(store, 'sp');
          }
          commit(store);
          liveIds.length = 0;
          liveIds.push(...txLiveIds);
        } else {
          commit(store);
          liveIds.length = 0;
          liveIds.push(...txLiveIds);
        }
      } else {
        liveIds.length = 0;
        liveIds.push(...txLiveIds);
      }

      // Pull subscriptions at staggered rates
      for (let i = 0; i < subs.length; i++) {
        if (step % (i + 1) === 0 || step === 249) {
          const entry = subs[i]!;
          const pulled = entry.sub.pull();
          expect(pulled.status).toBe('ok');
          if (pulled.status === 'ok') {
            entry.client = applyDelta(entry.client, pulled.delta);
            expect(entry.client).toEqual(freshOf(store, entry.cfg));
          }
        }
      }
    }
  });
});
