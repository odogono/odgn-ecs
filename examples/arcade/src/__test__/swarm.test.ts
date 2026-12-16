import { expect, test } from 'bun:test';

import { WIDTH } from '../sim/arena';
import { CASTLE } from '../sim/castle';
import { createSim, type Sim } from '../sim/sim';
import { drones } from '../sim/swarm';
import { createBattle } from './battle';

const awaitLaunch = (sim: Sim) => {
  for (let i = 0; i < 60; i++) {
    sim.frame();
    if (drones(sim.world).length) {
      return;
    }
  }
  throw new Error('No drones within one second of the Hive entrance');
};

test('Hive launches a capped fan, pursues the pilot and replaces only lost slots', async () => {
  const cues: string[] = [];
  const sim = await createBattle({
    hivePractice: true,
    onCue: c => cues.push(c.kind)
  });
  const { world } = sim;
  const hive = world.query({ with: ['swarm'] })!;
  const first = hive.swarm.nextAt;
  expect(drones(world)).toHaveLength(0);
  while (world.time < first) {
    sim.frame();
  }
  const flock = drones(world);
  expect(flock).toHaveLength(20);
  expect(cues).toEqual(['swarm']);
  expect(flock.every(d => d.drone.castle === hive.id)).toBe(true);
  expect(new Set(flock.map(d => d.velocity.y)).size).toBe(20);
  expect(sim.snapshot().entities.filter(e => e.kind === 'drone')).toHaveLength(
    20
  );
  for (let i = 0; i < 60; i++) {
    sim.frame();
  }
  expect(world.query({ with: ['swarm'] })!.swarm.x).toBeLessThan(
    CASTLE.x - 100
  );
  world.delete(drones(world)[0]!);
  world.flush();
  sim.frame();
  expect(drones(world)).toHaveLength(19);
  world.query({ with: ['swarm'] })!.swarm.nextAt = world.time;
  world.flush();
  sim.frame();
  const restored = drones(world);
  expect(restored).toHaveLength(20);
  expect(new Set(restored.map(d => d.drone.slot)).size).toBe(20);
  expect(restored.filter(d => flock.some(f => f.id === d.id))).toHaveLength(19);
  await world.close();
});

test('a shot across the seam bursts a cluster once and scatters survivors', async () => {
  const impacts: string[] = [];
  const sim = await createBattle({
    hivePractice: true,
    onImpact: i => impacts.push(i.kind),
    swarmSize: 3
  });
  const { world } = sim;
  awaitLaunch(sim);
  const flock = drones(world);
  for (const [i, d] of flock.entries()) {
    d.transform.x = [WIDTH - 2, 20, 75][i]!;
    d.transform.y = 150;
    d.velocity.x = d.velocity.y = 0;
  }
  for (let i = 0; i < 2; i++) {
    world.create({
      bullet: { ttl: 1000 },
      collider: { radius: 2 },
      transform: { rotation: 0, x: 1, y: 150 },
      velocity: { spin: 0, x: 0, y: 0 }
    });
  }
  world.flush();
  sim.frame();
  expect(sim.snapshot().score).toBe(20);
  expect(impacts).toEqual(['drone', 'drone']);
  expect(world.queryAll({ with: ['bullet'] })).toHaveLength(1);
  const remaining = drones(world);
  expect(remaining).toHaveLength(1);
  expect(remaining[0]!.velocity.x).toBeGreaterThan(0);
  expect(remaining[0]!.drone.scatterUntil).toBeGreaterThan(world.time);
  await world.close();
});

test('drone contact wraps, costs one life and scores nothing', async () => {
  const sim = await createBattle({ hivePractice: true });
  const { world } = sim;
  awaitLaunch(sim);
  world.query({ with: ['ship', 'transform'] })!.transform.x = 2;
  for (const d of drones(world)) {
    d.transform.x = WIDTH - 2;
    d.velocity.x = d.velocity.y = 0;
  }
  world.flush();
  sim.frame();
  expect(sim.snapshot()).toMatchObject({ lives: 2, score: 0 });
  expect(drones(world)).toHaveLength(19);
  await world.close();
});

test('destroying the Hive clears drones before the next wave', async () => {
  const sim = await createBattle({ hivePractice: true });
  const { world } = sim;
  awaitLaunch(sim);
  world.create({
    bullet: { ttl: 1000 },
    collider: { radius: 2 },
    transform: { ...CASTLE, rotation: 0 },
    velocity: { spin: 0, x: 0, y: 0 }
  });
  world.flush();
  sim.frame();
  expect(sim.snapshot().explosionAt).toBeDefined();
  expect(drones(world)).toHaveLength(0);
  expect(world.query({ with: ['swarm'] })).toBeNull();
  await world.close();
});

test('only a full Hive launches drones in Sector Patrol', async () => {
  const sim = await createSim({ scenario: 'sector' });
  const { world } = sim;
  world.query({ with: ['ship'] })!.ship.wave = 2;
  world.flush();
  sim.frame();
  const hive = world.query({ with: ['swarm', 'castle'] })!;
  expect(hive.castle.variant).toBe(3);
  while (world.time < hive.castle.launchAt + 600) {
    sim.frame();
  }
  expect(drones(world).map(d => d.drone.castle)).toEqual(
    Array(20).fill(hive.id)
  );
  await world.close();

  const linked = await createBattle({
    linkedPractice: true,
    scenario: 'sector'
  });
  expect(linked.world.query({ with: ['swarm'] })).toBeNull();
  await linked.world.close();
});
