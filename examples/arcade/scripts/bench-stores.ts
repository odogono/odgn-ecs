/// <reference lib="dom" />

import { cpus, release } from 'node:os';
import { dirname, join } from 'node:path';
import { parseArgs } from 'node:util';

import { chromium } from 'playwright';

import {
  FRAMES,
  SEED,
  WARMUP,
  compare,
  median,
  replay,
  workloads,
  type Result,
  type Selection,
  type Trial
} from '../src/store-bench';

// Use the same SQLite WASM distribution and Worker isolation as the game.
// Playwright fulfils the requests locally, without a listening server.
const browserRuns = async (pairs: number) => {
  const build = await Bun.build({
    entrypoints: [join(import.meta.dir, 'bench-worker.ts')],
    external: ['bun:sqlite', 'node:fs'],
    format: 'esm',
    target: 'browser'
  });
  if (!build.success) {
    throw new AggregateError(
      build.logs,
      'Could not bundle the benchmark Worker'
    );
  }
  const dist = dirname(
    Bun.resolveSync('@sqlite.org/sqlite-wasm', import.meta.dir)
  );
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    const headers = {
      'Cross-Origin-Embedder-Policy': 'require-corp',
      'Cross-Origin-Opener-Policy': 'same-origin'
    };
    await page.route('https://arcade.test/**', async route => {
      const path = new URL(route.request().url()).pathname;
      if (path === '/') {
        await route.fulfill({
          body: '<!doctype html>',
          contentType: 'text/html',
          headers
        });
      } else if (path === '/bench-worker.js') {
        await route.fulfill({
          body: await build.outputs[0]!.text(),
          contentType: 'text/javascript',
          headers
        });
      } else if (
        path === '/sqlite3.wasm' ||
        path === '/sqlite3-opfs-async-proxy.js'
      ) {
        await route.fulfill({ headers, path: join(dist, path) });
      } else {
        await route.abort();
      }
    });
    await page.goto('https://arcade.test/');
    const worker = await page.evaluateHandle(
      () => new Worker('/bench-worker.js', { type: 'module' })
    );
    const run = (trial: Trial) =>
      worker.evaluate(
        (w, data) =>
          new Promise<Result>((resolve, reject) => {
            w.onmessage = ({ data: reply }) =>
              reply.error ? reject(new Error(reply.error)) : resolve(reply);
            w.onerror = event => reject(new Error(event.message));
            w.postMessage(data);
          }),
        trial
      );
    return {
      results: await compare('wasm', pairs, run, selection),
      runtime: 'Chromium',
      version: browser.version()
    };
  } finally {
    await browser.close();
  }
};

const { values } = parseArgs({
  options: {
    debris: { type: 'boolean' },
    json: { type: 'boolean' },
    pairs: { default: '4', type: 'string' },
    runtime: { default: 'both', type: 'string' },
    swarm: { type: 'string' }
  }
});
const pairs = Number(values.pairs);
const swarmSize = values.swarm === undefined ? undefined : Number(values.swarm);
if (
  !Number.isSafeInteger(pairs) ||
  pairs < 1 ||
  (values.debris && swarmSize !== undefined) ||
  (swarmSize !== undefined &&
    (!Number.isSafeInteger(swarmSize) || swarmSize < 1 || swarmSize > 5000)) ||
  !['bun', 'browser', 'both'].includes(values.runtime)
) {
  throw new Error(
    'Usage: bun run bench:stores [--runtime bun|browser|both] [--pairs N] [--swarm 1-5000 | --debris] [--json]'
  );
}
const selection: Selection =
  swarmSize !== undefined
    ? { kind: 'swarm', size: swarmSize }
    : values.debris
      ? { kind: 'debris' }
      : { kind: 'default' };
const runs = [];
if (values.runtime !== 'browser') {
  console.error(`Running ${pairs} pairs per workload in Bun…`);
  runs.push({
    results: await compare('bun', pairs, replay, selection),
    runtime: 'Bun',
    version: Bun.version
  });
}
if (values.runtime !== 'bun') {
  console.error(`Running ${pairs} pairs per workload in Chromium…`);
  runs.push(await browserRuns(pairs));
}
const machine = {
  arch: process.arch,
  cpu: cpus()[0]?.model,
  os: process.platform,
  release: release()
};
if (values.json) {
  console.log(
    JSON.stringify(
      {
        bun: Bun.version,
        frames: FRAMES,
        machine,
        pairs,
        runs,
        seed: SEED,
        warmup: WARMUP
      },
      null,
      2
    )
  );
} else {
  console.log(
    `${machine.cpu} · ${machine.os} ${machine.release} ${machine.arch} · seed ${SEED} · ${pairs} pairs · ${WARMUP} warm-up + ${FRAMES} timed frames`
  );
  console.log(
    'Median across runs in ms. Step includes flush. Total includes step and snapshot.'
  );
  for (const { results, runtime, version } of runs) {
    console.log(
      `\n${runtime} ${version} · SQLite ${results.find(r => r.sqliteVersion)!.sqliteVersion} · replays matched`
    );
    if (selection.kind === 'debris') {
      for (const backend of ['memory', 'sqlite']) {
        const trials = results.filter(r => r.backend === backend);
        const worst = median(trials.map(r => r.breakupMaxMs!));
        console.log(
          `${backend} · peak ${trials[0]!.peakDebris} fragments · median of slowest breakup frames ${worst.toFixed(3)} ms`
        );
      }
    }
    if (selection.kind === 'swarm') {
      console.log(
        `Hive capacity ${selection.size} · mean live drones ${results[0]!.meanDrones}`
      );
    }
    console.log(
      'Scenario Store      mean     p50     p95     p99    step   flush    snap  >16.67ms'
    );
    for (const workload of workloads(selection)) {
      for (const backend of ['memory', 'sqlite']) {
        const trials = results.filter(
          r => r.workload === workload && r.backend === backend
        );
        const fields = [
          'mean',
          'p50',
          'p95',
          'p99',
          'step',
          'flush',
          'snapshot'
        ] as const;
        const cells = fields
          .map(key =>
            median(trials.map(r => r[key]))
              .toFixed(3)
              .padStart(7)
          )
          .join(' ');
        const missed = trials.reduce((sum, t) => sum + t.overBudget, 0);
        console.log(
          `${workload.padEnd(8)} ${backend.padEnd(7)} ${cells}  ${missed}/${pairs * FRAMES}`
        );
      }
    }
  }
}
