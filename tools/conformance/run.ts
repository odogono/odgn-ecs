/* eslint-disable no-console */
// CLI entry point for generated cross-language Store conformance
// (docs/plans/conformance.md).
//
//   bun run check:conformance                          fixed seed, 1000 cases
//   bun tools/conformance/run.ts --seed 12345          replay a seed
//   bun tools/conformance/run.ts --runs 200            override case count
//   bun tools/conformance/run.ts --long                random seed, 10 minutes
//   bun tools/conformance/run.ts --long --duration 60  random seed, 60 seconds
//   bun tools/conformance/run.ts --ts-only             TypeScript backends only
import { spawnSync } from 'node:child_process';
import { join, resolve } from 'node:path';

import { JsonLinesWorker } from './protocol';
import { runConformance, type BackendExecutor } from './runner';

const ROOT = resolve(import.meta.dir, '../..');
const ELIXIR_SQLITE = join(ROOT, 'impl/elixir/odgn_ecs_sqlite');

const DEFAULT_SEED = 20261222;
const DEFAULT_RUNS = 1000;
const DEFAULT_LONG_SECONDS = 600;

const parseArgValue = (args: string[], flag: string): string | undefined => {
  const idx = args.indexOf(flag);
  if (idx >= 0 && idx + 1 < args.length) {
    return args[idx + 1];
  }
  const prefix = `${flag}=`;
  const hit = args.find(a => a.startsWith(prefix));
  return hit ? hit.slice(prefix.length) : undefined;
};

const args = process.argv.slice(2);
const isLong = args.includes('--long');
const tsOnly = args.includes('--ts-only');

const seedRaw = parseArgValue(args, '--seed');
const seed =
  seedRaw !== undefined
    ? Number.parseInt(seedRaw, 10)
    : isLong
      ? Math.floor(Math.random() * 2_000_000_000)
      : DEFAULT_SEED;

const runsRaw = parseArgValue(args, '--runs');
const numRuns =
  runsRaw !== undefined
    ? Number.parseInt(runsRaw, 10)
    : isLong
      ? 1_000_000
      : DEFAULT_RUNS;

const durationRaw = parseArgValue(args, '--duration');
const maxDurationMs =
  durationRaw !== undefined
    ? Number.parseInt(durationRaw, 10) * 1000
    : isLong
      ? DEFAULT_LONG_SECONDS * 1000
      : undefined;

if (!Number.isInteger(seed) || !Number.isInteger(numRuns) || numRuns < 1) {
  console.error('Invalid --seed or --runs argument');
  process.exit(2);
}

const compileElixir = () => {
  const res = spawnSync('mix', ['compile'], {
    cwd: ELIXIR_SQLITE,
    encoding: 'utf8',
    env: process.env
  });
  if (res.status !== 0) {
    throw new Error(
      `mix compile in ${ELIXIR_SQLITE} failed:\n${res.stdout}${res.stderr}`
    );
  }
};

const workers: JsonLinesWorker[] = [];
const executors: BackendExecutor[] = [];

try {
  const tsWorker = new JsonLinesWorker({
    args: [join(import.meta.dir, 'worker-ts.ts')],
    command: process.execPath,
    cwd: import.meta.dir,
    name: 'ts'
  });
  workers.push(tsWorker);
  const tsBackends = await tsWorker.start();
  for (const name of tsBackends) {
    executors.push({ name, run: c => tsWorker.run(name, c) });
  }

  if (!tsOnly) {
    compileElixir();
    const elixirWorker = new JsonLinesWorker({
      args: ['run', '--no-compile', join(import.meta.dir, 'worker-elixir.exs')],
      command: 'mix',
      cwd: ELIXIR_SQLITE,
      name: 'elixir'
    });
    workers.push(elixirWorker);
    const elixirBackends = await elixirWorker.start();
    for (const name of elixirBackends) {
      executors.push({ name, run: c => elixirWorker.run(name, c) });
    }
  }

  const backendNames = executors.map(e => e.name).join(', ');
  console.log(
    `conformance: seed=${seed} runs=${isLong ? `long (${Math.round((maxDurationMs ?? 0) / 1000)}s)` : numRuns} backends=[${backendNames}]`
  );

  const summary = await runConformance({
    baselineBackend: 'ts-memory',
    checkCoverage: true,
    executors,
    maxDurationMs,
    numRuns,
    replayFlags: tsOnly ? ['--ts-only'] : [],
    seed
  });

  if (summary.mismatch) {
    console.error(summary.mismatch.report);
    process.exitCode = 1;
  } else if (!summary.ok) {
    console.error(
      `conformance: coverage check failed after ${summary.casesRun} cases (${(summary.elapsedMs / 1000).toFixed(2)}s)`
    );
    if (summary.missingOps.length > 0) {
      console.error(`  missing ops: ${summary.missingOps.join(', ')}`);
    }
    if (summary.missingErrors.length > 0) {
      console.error(
        `  missing error kinds: ${summary.missingErrors.join(', ')}`
      );
    }
    process.exitCode = 1;
  } else {
    const secs = (summary.elapsedMs / 1000).toFixed(2);
    console.log(
      `conformance: ${summary.casesRun} cases passed across ${executors.length} backends in ${secs}s (seed=${seed})`
    );
    console.log(
      `  ops: ${Object.entries(summary.opCounts)
        .map(([k, v]) => `${k}=${v}`)
        .join(' ')}`
    );
    console.log(
      `  errors: ${Object.entries(summary.errorCounts)
        .map(([k, v]) => `${k}=${v}`)
        .join(' ')}`
    );
  }
} finally {
  await Promise.all(workers.map(w => w.close()));
}
