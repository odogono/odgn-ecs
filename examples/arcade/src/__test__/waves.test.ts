import { expect, test } from 'bun:test';

import { LAUNCH } from '../sim/castle';
import { createSim } from '../sim/sim';
import { wavePlan } from '../sim/waves';

test('every castle can be breached and the next cycle keeps the score', async () => {
  // Isolate shield balance from dodging. Use real shots, repairs and wave Events.
  const sim = await createSim({ godMode: true, seed: 1 });
  const { world } = sim;
  const names = ['Citadel', 'Vortex', 'Hive', 'Bastion', 'Citadel'] as const;
  let score = 0;
  for (const [index, name] of names.entries()) {
    for (let i = 0; i < 100 && !world.query({ with: ['castle'] }); i++) {
      sim.frame();
    }
    const state = sim.snapshot();
    expect(state.wave).toBe(index + 1);
    expect(state.score).toBe(score);
    const plan = wavePlan(state.wave);
    expect(plan.name).toBe(name);
    expect(
      world.queryAll({ with: ['patrol', 'targeting', 'health'] })
    ).toHaveLength([0, 1, 1, 2, 1][index]!);
    const core = world.query({ with: ['castle', 'mineSpawner'] })!;
    expect(core.castle.points).toBe(500 + 100 * index);
    expect(core.castle.fireInterval).toBe(plan.fireMs);
    expect(core.mineSpawner.limit).toBe(name === 'Hive' ? 1 : 3);
    expect(core.mineSpawner.interval).toBe(plan.mineMs);
    expect(state.rings!.map(r => r.spin)).toEqual(plan.spin);
    expect(
      state.rings![1]!.plates.every(p => p.hp === (name === 'Bastion' ? 4 : 3))
    ).toBe(true);
    expect(world.query({ with: ['regeneration'] })!.regeneration.interval).toBe(
      plan.repairMs
    );
    if (index === 4) {
      break;
    }
    while (world.time < state.launchAt!) {
      sim.frame();
    }
    const player = world.query({ with: ['ship', 'transform', 'velocity'] })!;
    player.velocity.y = 0;
    player.transform.y = LAUNCH.y;
    player.transform.rotation = 0;
    world.flush();
    for (let i = 0; i < 900 && world.query({ with: ['castle'] }); i++) {
      sim.frame({ fire: true, thrust: false, turn: 0 });
    }
    const cleared = sim.snapshot();
    expect(cleared.explosionAt).toBeDefined();
    expect(world.queryAll({ with: ['patrol'] })).toHaveLength(0);
    expect(cleared.score).toBeGreaterThanOrEqual(score + plan.points);
    score = cleared.score;
  }
  await world.close();
}, 15_000);

test('each cycle raises the pace until the fifth, while points keep growing', () => {
  for (let wave = 1; wave <= 4; wave++) {
    const first = wavePlan(wave);
    const second = wavePlan(wave + 4);
    expect(second.name).toBe(first.name);
    expect(Math.abs(second.spin[0]!)).toBeGreaterThan(Math.abs(first.spin[0]!));
    expect(second.fireMs).toBeLessThan(first.fireMs);
    expect(second.mineMs).toBeLessThan(first.mineMs);
    expect(second.repairMs).toBeLessThan(first.repairMs);
    const capped = wavePlan(wave + 16);
    expect(wavePlan(wave + 20)).toEqual({
      ...capped,
      points: capped.points + 400
    });
  }
});
