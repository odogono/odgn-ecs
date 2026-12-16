import { expect, test } from 'bun:test';

import { compare, median } from '../store-bench';

test('benchmark alternates stores and checks each workload separately', async () => {
  const trials = await compare('bun', 2, async trial => ({
    ...trial,
    fingerprint: trial.workload
  }));
  for (const workload of ['classic', 'linked']) {
    const group = trials.filter(r => r.workload === workload);
    expect(group.map(r => r.backend)).toEqual([
      'memory',
      'sqlite',
      'sqlite',
      'memory'
    ]);
    expect(group.every(r => r.driver === 'bun')).toBe(true);
  }
  expect(median([4, 2, 3, 1])).toBe(2.5);
  expect(median([3, 1, 2])).toBe(2);
});

test('a different replay stops the comparison even on a later repetition', async () => {
  let count = 0;
  const comparison = compare('wasm', 2, async () => ({
    fingerprint: ++count === 3 ? 'changed' : 'original'
  }));
  await expect(comparison).rejects.toThrow(
    'classic replay mismatch in pair 2 (sqlite)'
  );
  expect(count).toBe(3);
});

test('swarm comparison uses the requested capacity on both stores', async () => {
  const trials = await compare(
    'bun',
    1,
    async trial => ({ ...trial, fingerprint: 'same' }),
    { kind: 'swarm', size: 1000 }
  );
  expect(trials.map(t => [t.workload, t.backend, t.swarmSize])).toEqual([
    ['swarm', 'memory', 1000],
    ['swarm', 'sqlite', 1000]
  ]);
});

test('the debris comparison runs only the sector breakup replay', async () => {
  const trials = await compare(
    'wasm',
    1,
    async trial => ({ ...trial, fingerprint: 'same' }),
    { kind: 'debris' }
  );
  expect(trials.map(t => [t.workload, t.backend])).toEqual([
    ['debris', 'memory'],
    ['debris', 'sqlite']
  ]);
});
