import {
  median,
  workloads,
  type Result,
  type Selection,
  type Trial
} from './store-bench';

export type Mode = 'baseline' | 'disabled' | 'recording';

type Sample = Pick<
  Result,
  'fingerprint' | 'p50' | 'recorded' | 'sqliteVersion'
>;

export const compareBuilds = async <T extends Sample>(
  pairs: number,
  run: (mode: Mode, trial: Trial) => Promise<T>,
  selection: Selection = { kind: 'default' }
) => {
  const comparisons = [];
  const fingerprints = new Map<string, string>();
  let sqliteVersion: string | undefined;
  const sample = async (mode: Mode, trial: Trial, pair: number) => {
    const { backend, workload } = trial;
    const result = await run(mode, trial);
    const label = `${workload} ${backend} ${mode} pair ${pair}`;
    if (backend === 'sqlite') {
      sqliteVersion ??= result.sqliteVersion;
      if (!sqliteVersion || result.sqliteVersion !== sqliteVersion) {
        throw new Error(`${label}: SQLite version mismatch`);
      }
    }
    if ((mode === 'recording') !== Boolean(result.recorded)) {
      throw new Error(`${label}: unexpected recording state`);
    }
    const expected = fingerprints.get(workload);
    if (expected !== undefined && expected !== result.fingerprint) {
      throw new Error(
        `${label}: replay mismatch, expected ${expected}, got ${result.fingerprint}`
      );
    }
    fingerprints.set(workload, result.fingerprint);
    return { ...result, mode };
  };

  // Finish all disabled measurements before starting any recorders.
  for (const [from, to] of [
    ['baseline', 'disabled'],
    ['disabled', 'recording']
  ] as const) {
    for (const workload of workloads(selection)) {
      for (const backend of ['memory', 'sqlite'] as const) {
        const trial: Trial = {
          backend,
          driver: 'wasm',
          swarmSize: selection.kind === 'swarm' ? selection.size : undefined,
          workload
        };
        const trials = [];
        for (let i = 0; i < pairs; i++) {
          const first = await sample(i % 2 ? to : from, trial, i + 1);
          const second = await sample(i % 2 ? from : to, trial, i + 1);
          const [before, after] =
            first.mode === to ? [second, first] : [first, second];
          const percent = (100 * (after.p50 - before.p50)) / before.p50;
          trials.push({ first, percent, second });
        }
        const percent = median(trials.map(t => t.percent));
        const above = trials.filter(t => t.percent > 2);
        const sustained =
          percent > 2 &&
          above.length >= 0.75 * pairs &&
          above.some(t => t.first.mode === from) &&
          above.some(t => t.first.mode === to);
        comparisons.push({
          backend,
          from,
          percent,
          sustained,
          to,
          trials,
          workload
        });
      }
    }
  }
  return comparisons;
};
