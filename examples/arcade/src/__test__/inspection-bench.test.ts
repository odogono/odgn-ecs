import { expect, test } from 'bun:test';

import { compareBuilds, type Mode } from '../inspection-bench';
import type { Trial } from '../store-bench';

const sample = (mode: Mode, trial: Trial) => ({
  ...trial,
  fingerprint: trial.workload,
  p50: { baseline: 100, disabled: 110, recording: 165 }[mode],
  recorded: mode === 'recording' ? 42 : undefined,
  sqliteVersion: trial.backend === 'sqlite' ? '3.54.1' : undefined
});

test('pair builds in both orders on a fixed workload, backend and driver', async () => {
  const order: string[] = [];
  const groups = await compareBuilds(2, async (mode, trial) => {
    order.push(mode);
    return sample(mode, trial);
  });
  expect(groups).toHaveLength(8);
  expect(order).toEqual([
    ...Array(4).fill(['baseline', 'disabled', 'disabled', 'baseline']).flat(),
    ...Array(4).fill(['disabled', 'recording', 'recording', 'disabled']).flat()
  ]);
  for (const { backend, percent, to, trials, workload } of groups) {
    for (const { first, second } of trials) {
      for (const result of [first, second]) {
        expect(result).toMatchObject({ backend, driver: 'wasm', workload });
      }
    }
    expect(percent).toBe(to === 'disabled' ? 10 : 50);
  }
});

test('use the median of paired changes and flag any disabled median above 2%', async () => {
  // Vary the denominators so the change between medians would be different.
  const times = {
    baseline: [100, 200, 300, 400, 100, 100, 100, 100],
    disabled: [101, 206, 315, 560, 102, 102, 105, 106]
  };
  const groups = await compareBuilds(
    4,
    async (mode, trial) => {
      const result = sample(mode, trial);
      if (mode !== 'recording') {
        result.p50 = times[mode].shift() ?? result.p50;
      }
      return result;
    },
    { kind: 'swarm', size: 500 }
  );
  expect(groups[0]).toMatchObject({ investigate: true, percent: 4 });
  expect(groups[1]).toMatchObject({ investigate: true, percent: 3.5 });
  expect(
    groups.every(group =>
      group.trials.every(
        ({ first, second }) =>
          first.swarmSize === 500 && second.swarmSize === 500
      )
    )
  ).toBe(true);
});

test('exclude the threshold itself and the separate recording cost', async () => {
  const groups = await compareBuilds(
    1,
    async (mode, trial) => ({
      ...sample(mode, trial),
      p50: { baseline: 100, disabled: 102, recording: 153 }[mode]
    }),
    { kind: 'debris' }
  );
  expect(groups[0]).toMatchObject({ investigate: false, percent: 2 });
  expect(groups[2]).toMatchObject({ investigate: false, percent: 50 });
});

test('compare later trials and the enabled phase to the original replay', async () => {
  for (const bad of ['baseline', 'disabled', 'recording']) {
    let seen = 0;
    const report = compareBuilds(2, async (mode, trial) => ({
      ...sample(mode, trial),
      fingerprint: mode === bad && ++seen === 2 ? 'changed' : trial.workload
    }));
    await expect(report).rejects.toThrow(`${bad} pair 2: replay mismatch`);
  }
});

test('reject driver drift and missing recording evidence', async () => {
  const changed = compareBuilds(1, async (mode, trial) => ({
    ...sample(mode, trial),
    sqliteVersion: mode === 'baseline' ? '3.54.1' : '3.51.0'
  }));
  await expect(changed).rejects.toThrow('SQLite version mismatch');
  const missing = compareBuilds(1, async (mode, trial) => ({
    ...sample(mode, trial),
    recorded: undefined
  }));
  await expect(missing).rejects.toThrow(
    'recording pair 1: unexpected recording state'
  );
});
