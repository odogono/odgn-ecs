/* eslint-disable no-console */
// Arcade's benchmark, from the repository root. It first checks that Arcade
// still plays the game the pre-extraction baseline recorded
// (spec/ecs-baseline/worlds/arcade.json), since timings of a different game
// mean nothing. Then it runs the timed benchmark, examples/arcade/src/bench.ts,
// passing on any arguments.
//
//   bun run bench                         the fingerprint, then every variant
//   bun run bench -- --k 500 --variant memory
//   bun bench/arcade.ts --fingerprint     the fingerprint alone
//
// The fingerprint runs bench.ts's scenario (seed 42, god mode, the scripted
// input) for K = 100, 500 and 1000 using private memory in Bun. It takes a
// SHA-256 of the snapshot every 60 Frames, and the last snapshot's totals.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { scriptedInput } from '../examples/arcade/src/bench-input';
import { createSim } from '../examples/arcade/src/sim/sim';

const ROOT = resolve(import.meta.dir, '..');
const BASELINE = join(ROOT, 'spec/ecs-baseline/worlds/arcade.json');

type Fingerprint = {
  frames: number;
  input: string;
  runs: {
    checkpoints: string[];
    k: number;
    last: Record<string, unknown>;
  }[];
  seed: number;
};

const sha256 = (text: string) =>
  new Bun.CryptoHasher('sha256').update(text).digest('hex');

/** What Arcade's scenario leaves in the World, as the baseline recorded it */
export const fingerprint = async ({
  frames,
  ks,
  seed
}: {
  frames: number;
  ks: number[];
  seed: number;
}): Promise<Fingerprint> => {
  const runs = [];
  for (const k of ks) {
    const sim = await createSim({
      godMode: true,
      scenario: 'asteroids',
      seed,
      steadyAsteroids: k,
      wrapCollisions: false
    });
    const checkpoints: string[] = [];
    let last = sim.snapshot();
    for (let i = 0; i < frames; i++) {
      sim.frame(scriptedInput(i));
      if ((i + 1) % 60 === 0) {
        last = sim.snapshot();
        checkpoints.push(sha256(JSON.stringify(last)));
      }
    }
    await sim.world.close();
    const kinds: Record<string, number> = {};
    for (const e of last.entities) {
      kinds[e.kind] = (kinds[e.kind] ?? 0) + 1;
    }
    runs.push({
      checkpoints,
      k,
      last: {
        entities: kinds,
        lives: last.lives,
        score: last.score,
        time: last.time,
        wave: last.wave
      }
    });
  }
  return { frames, input: 'bench.ts scriptedInput', runs, seed };
};

const baseline = JSON.parse(readFileSync(BASELINE, 'utf8')) as Fingerprint;
const actual = await fingerprint({
  frames: baseline.frames,
  ks: baseline.runs.map(r => r.k),
  seed: baseline.seed
});
if (JSON.stringify(actual) !== JSON.stringify(baseline)) {
  console.error(
    'arcade: the game differs from the pre-extraction baseline ' +
      '(spec/ecs-baseline/worlds/arcade.json), so its timings are not comparable:'
  );
  console.error(JSON.stringify(actual, null, 1));
  process.exit(1);
}
console.log(
  `arcade: plays the baseline's game (seed ${baseline.seed}, K ${baseline.runs
    .map(r => r.k)
    .join(', ')}, ${baseline.frames} Frames)`
);

const args = process.argv.slice(2);
if (!args.includes('--fingerprint')) {
  const bench = spawnSync('bun', ['src/bench.ts', ...args], {
    cwd: join(ROOT, 'examples/arcade'),
    stdio: 'inherit'
  });
  process.exit(bench.status ?? 1);
}
