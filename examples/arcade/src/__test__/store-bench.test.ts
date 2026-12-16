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
