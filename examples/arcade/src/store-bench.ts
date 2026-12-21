import {
  registerSqliteBackend,
  sqliteDb,
  type DatabaseType
} from '@odgn/ecs-sqlite';
import type { startRecording } from '@odgn/ecs/inspect';

import { DEMO_SEED, demoInput } from './browser/demo';
import { FRAME_MS, createSim, type InputState } from './sim/sim';

export const WARMUP = 200;
export const FRAMES = 1000;
export const SEED = DEMO_SEED;
export type Workload = 'classic' | 'linked' | 'swarm' | 'debris';
export type Selection =
  { kind: 'default' } | { kind: 'debris' } | { kind: 'swarm'; size: number };
export const workloads = (selection: Selection): Workload[] =>
  selection.kind === 'default' ? ['classic', 'linked'] : [selection.kind];
export type Backend = 'memory' | 'sqlite';

// Burn towards the repair link, then coast, turning and firing through the
// hunters. The ship can lose lives and respawn as it would in the game.
const linkedInput = (frame: number): InputState => {
  const t = frame - WARMUP;
  return {
    fire: t >= 0,
    thrust: t >= 0 && t < 64,
    turn: t < 0 ? 0 : t < 16 ? -1 : t % 120 < 40 ? 1 : 0
  };
};

export const median = (values: number[]) => {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2
    ? sorted[mid]!
    : (sorted[mid - 1]! + sorted[mid]!) / 2;
};

export type Trial = {
  backend: Backend;
  driver: DatabaseType;
  swarmSize?: number;
  workload: Workload;
};

export const replay = async (
  { backend, driver, swarmSize, workload }: Trial,
  record?: typeof startRecording
) => {
  const linked = workload === 'linked';
  const breakup = workload === 'debris';
  if (backend === 'sqlite') {
    registerSqliteBackend();
  }
  const sim = await createSim({
    ...(backend === 'sqlite' && { dbType: driver, path: ':memory:' }),
    godMode: breakup || workload === 'swarm',
    practice: linked ? 'linked' : workload === 'swarm' ? 'hive' : undefined,
    scenario: linked || breakup ? 'sector' : 'castle',
    seed: SEED,
    swarmSize
  });
  try {
    const actual = sim.world.store.backend.name;
    if (actual !== backend) {
      throw new Error(`Requested ${backend}, opened ${actual}`);
    }
    const sqliteVersion =
      backend === 'sqlite'
        ? (
            sqliteDb(sim.world).query('SELECT sqlite_version() AS version') as {
              version: string;
            }[]
          )[0]!.version
        : undefined;
    const attached = record?.(sim.world, { systems: true });
    if (attached?.status === 'busy') {
      throw new Error('Could not attach the recorder');
    }
    const input = workload === 'classic' || breakup ? demoInput : linkedInput;
    let peakDebris = 0;
    let breakupMaxMs = 0;
    let droneFrames = 0;
    const totals: number[] = [];
    const flush: number[] = [];
    const steps: number[] = [];
    const snapshots: number[] = [];
    const checkpoints: string[] = [];
    for (let frame = 0; frame < WARMUP + FRAMES; frame++) {
      const controls = input(frame);
      const start = performance.now();
      const timing = sim.frame(controls);
      const advanced = performance.now();
      const snapshot = sim.snapshot();
      const end = performance.now();
      if (frame >= WARMUP) {
        totals.push(end - start);
        steps.push(advanced - start);
        snapshots.push(end - advanced);
        flush.push(timing.flush);
        if (breakup) {
          let count = 0;
          for (const entity of snapshot.entities) {
            if (entity.kind === 'debris') {
              count++;
            }
          }
          // A short burst can peak and fade between full snapshot samples.
          checkpoints.push(String(count));
          peakDebris = Math.max(peakDebris, count);
          // Include the core hit and every frame of the shockwave.
          if (snapshot.castles?.some(c => c.explosionAt !== undefined)) {
            breakupMaxMs = Math.max(breakupMaxMs, end - start);
          }
        }
        if (workload === 'swarm') {
          for (const e of snapshot.entities) {
            if (e.kind === 'drone') {
              droneFrames++;
            }
          }
        }
      }
      // Compare the full simulation snapshots, including shield health and positions.
      // Keep serialisation and hashing outside the timed intervals.
      if ((frame + 1) % 60 === 0 || frame + 1 === WARMUP + FRAMES) {
        checkpoints.push(JSON.stringify(snapshot));
      }
    }
    if (breakup && !peakDebris) {
      throw new Error('Debris replay did not destroy a castle');
    }
    const digest = await crypto.subtle.digest(
      'SHA-256',
      new TextEncoder().encode(checkpoints.join('\n'))
    );
    const fingerprint = Array.from(new Uint8Array(digest), b =>
      b.toString(16).padStart(2, '0')
    ).join('');
    const page = attached?.value.read({ limit: 1 });
    if (page && (page.status !== 'active' || !page.records.length)) {
      throw new Error(`Recording failed: ${page.error ?? page.status}`);
    }
    const { lives, score, wave } = sim.snapshot();
    totals.sort((a, b) => a - b);
    return {
      backend,
      ...(breakup && { breakupMaxMs, peakDebris }),
      ...(workload === 'swarm' && {
        meanDrones: droneFrames / FRAMES,
        swarmSize
      }),
      ...(page && { recorded: page.latest }),
      fingerprint,
      flush: median(flush),
      lives,
      mean: totals.reduce((sum, t) => sum + t, 0) / FRAMES,
      overBudget: totals.filter(t => t > FRAME_MS).length,
      p50: median(totals),
      p95: totals[Math.ceil(FRAMES * 0.95) - 1]!,
      p99: totals[Math.ceil(FRAMES * 0.99) - 1]!,
      score,
      snapshot: median(snapshots),
      sqliteVersion,
      step: median(steps),
      wave,
      workload
    };
  } finally {
    await sim.world.close();
  }
};

export type Result = Awaited<ReturnType<typeof replay>>;

export const compare = async <T extends { fingerprint: string }>(
  driver: DatabaseType,
  pairs: number,
  run: (trial: Trial) => Promise<T>,
  selection: Selection = { kind: 'default' }
) => {
  const results: T[] = [];
  for (const workload of workloads(selection)) {
    let expected: string | undefined;
    for (let i = 0; i < pairs; i++) {
      const order: Backend[] =
        i % 2 ? ['sqlite', 'memory'] : ['memory', 'sqlite'];
      for (const backend of order) {
        const result = await run({
          backend,
          driver,
          swarmSize: selection.kind === 'swarm' ? selection.size : undefined,
          workload
        });
        expected ??= result.fingerprint;
        if (result.fingerprint !== expected) {
          throw new Error(
            `${workload} replay mismatch in pair ${i + 1} (${backend}): expected ${expected}, got ${result.fingerprint}`
          );
        }
        results.push(result);
      }
    }
  }
  return results;
};
