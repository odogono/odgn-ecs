/* eslint-disable no-console */
// What Arcade's seeded benchmark scenario leaves in the World, so a moved
// Arcade can be checked to play the same game before its timings are
// compared. It runs packages/arcade/src/bench.ts's scenario (seed 42, god
// mode, the same scripted input) on Bun's in-memory SQLite and prints, for
// each K, a SHA-256 of the snapshot after each 60 Frames, and the last
// snapshot's totals. Frame times are wall-clock and are not part of it.
//
//   bun spec/ecs-baseline/generate/arcade.ts [<out.json>]
import {
  createSim,
  type InputState
} from '../../../packages/arcade/src/sim/sim';

const SEED = 42;
const FRAMES = 360;
const KS = [100, 500, 1000];

/** As bench.ts's scriptedInput */
const scriptedInput = (i: number): InputState => ({
  fire: true,
  thrust: i % 120 < 20,
  turn: Math.sin(i / 50)
});

const sha256 = (text: string) =>
  new Bun.CryptoHasher('sha256').update(text).digest('hex');

const runs = [];
for (const k of KS) {
  const sim = await createSim({
    godMode: true,
    seed: SEED,
    steadyAsteroids: k
  });
  const checkpoints: string[] = [];
  let last = sim.snapshot();
  for (let i = 0; i < FRAMES; i++) {
    sim.frame(scriptedInput(i));
    if ((i + 1) % 60 === 0) {
      last = sim.snapshot();
      checkpoints.push(sha256(JSON.stringify(last)));
    }
  }
  sim.world.db.close();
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

const result = `${JSON.stringify(
  { frames: FRAMES, input: 'bench.ts scriptedInput', runs, seed: SEED },
  null,
  1
)}\n`;
const [out] = process.argv.slice(2);
if (out) {
  await Bun.write(out, result);
} else {
  process.stdout.write(result);
}
