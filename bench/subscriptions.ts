/* eslint-disable no-console */
// Sparse-change benchmark comparing incremental Query subscriptions against
// rerunning Store `select` across memory and SQLite, plus zero-subscription
// write overhead check.
//
//   bun bench/subscriptions.ts
import { createBunDatabase, sqliteBackend } from '../impl/ts/ecs-sqlite/src';
import {
  begin,
  closeStore,
  commit,
  component,
  createEntity,
  define,
  openStore,
  put,
  select,
  subscribeQuery,
  type QuerySubscriptionOptions,
  type Store
} from '../impl/ts/ecs/src/store';
import type { StoreBackend } from '../impl/ts/ecs/src/store/backend';

const setupWorld = (
  n: number,
  backend?: StoreBackend
): { ids: number[]; store: Store } => {
  const store = openStore(backend);
  define(
    store,
    component('pos', [
      { name: 'x', type: 'int' },
      { name: 'y', type: 'int' }
    ])
  );
  define(store, component('score', [{ name: 'v', type: 'int' }]));
  define(store, component('meta', [{ name: 'label', type: 'string' }]));

  const ids: number[] = [];
  begin(store);
  for (let i = 0; i < n; i++) {
    const id = createEntity(store);
    ids.push(id);
    put(store, id, 'pos', { x: i, y: i * 2 });
    put(store, id, 'score', { v: (i * 37) % n });
    put(store, id, 'meta', { label: `entity-${i}` });
  }
  commit(store);
  return { ids, store };
};

const runScenario = async (
  label: string,
  n: number,
  sparseCount: number,
  iterations: number,
  opts: QuerySubscriptionOptions,
  makeBackend?: () => Promise<StoreBackend>
) => {
  // 1. Baseline: rerun select after each sparse commit
  const { ids: baseIds, store: baseStore } = setupWorld(
    n,
    await makeBackend?.()
  );
  const baseStart = performance.now();
  for (let it = 0; it < iterations; it++) {
    begin(baseStore);
    for (let k = 0; k < sparseCount; k++) {
      const id = baseIds[(it * 13 + k * 7) % n]!;
      put(baseStore, id, 'pos', { x: it + k, y: it * 2 });
      put(baseStore, id, 'score', { v: (it * 19 + k * 11) % n });
    }
    commit(baseStore);
    const rows = select(baseStore, opts.select ?? [], {
      ...(opts.limit !== undefined ? { limit: opts.limit } : {}),
      ...(opts.offset !== undefined ? { offset: opts.offset } : {}),
      ...(opts.orderBy ? { orderBy: opts.orderBy } : {}),
      ...(opts.with ? { with: opts.with } : {})
    });
    void rows;
  }
  const rerunMs = performance.now() - baseStart;
  closeStore(baseStore);

  // 2. Incremental: subscribe + pull after each sparse commit
  const { ids: subIds, store: subStore } = setupWorld(n, await makeBackend?.());
  const subRes = subscribeQuery(subStore, opts);
  if (subRes.status !== 'ok') {
    throw new Error('subscribe failed');
  }
  const subStart = performance.now();
  for (let it = 0; it < iterations; it++) {
    begin(subStore);
    for (let k = 0; k < sparseCount; k++) {
      const id = subIds[(it * 13 + k * 7) % n]!;
      put(subStore, id, 'pos', { x: it + k, y: it * 2 });
      put(subStore, id, 'score', { v: (it * 19 + k * 11) % n });
    }
    commit(subStore);
    const res = subRes.subscription.pull();
    if (res.status !== 'ok') {
      throw new Error(`unexpected pull status: ${res.status}`);
    }
  }
  const pullMs = performance.now() - subStart;
  subRes.subscription.dispose();
  closeStore(subStore);

  const speedup = rerunMs / Math.max(pullMs, 0.001);
  console.log(
    `${label.padEnd(42)} rerun=${rerunMs.toFixed(2)}ms  pull=${pullMs.toFixed(2)}ms  speedup=${speedup.toFixed(1)}x`
  );
};

const scenarios: [string, QuerySubscriptionOptions][] = [
  ['unordered (N=2000, k=1)', { select: ['pos', 'meta'], with: ['pos'] }],
  [
    'ordered (N=2000, k=1)',
    {
      orderBy: [['score', 'v', 'desc']],
      select: ['pos', 'score'],
      with: ['pos']
    }
  ],
  [
    'paginated offset=50 limit=25 (N=2000, k=1)',
    {
      limit: 25,
      offset: 50,
      orderBy: [['score', 'v', 'desc']],
      select: ['pos', 'score'],
      with: ['pos']
    }
  ]
];

console.log('=== TypeScript Query Subscription Sparse-Change Benchmark ===');
for (const [name, opts] of scenarios) {
  await runScenario(`memory  | ${name}`, 2000, 1, 200, opts);
}
for (const [name, opts] of scenarios) {
  await runScenario(`sqlite  | ${name}`, 2000, 1, 200, opts, async () =>
    sqliteBackend(await createBunDatabase({ path: ':memory:' }))
  );
}
