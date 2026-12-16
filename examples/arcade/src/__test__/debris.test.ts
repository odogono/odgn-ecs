import { expect, test } from 'bun:test';

import { SECTOR, type Position } from '../sim/arena';
import { CASTLE, OUTPOST, RINGS, impactTime } from '../sim/castle';
import { fragments } from '../sim/debris';
import type { Sim } from '../sim/sim';
import { createBattle } from './battle';

const shoot = ({ world }: Sim, p: Position) =>
  world.create({
    bullet: { ttl: 1000 },
    collider: { radius: 2 },
    transform: { rotation: 0, x: p.x, y: p.y },
    velocity: { spin: 0, x: 0, y: 0 }
  });
const shard = ({ world }: Sim, x: number, expiresAt = world.time + 1000) =>
  world.create({
    collider: { radius: 14 },
    debris: { expiresAt },
    transform: { rotation: 0, x, y: 100 },
    velocity: { spin: 2, x: 0, y: 0 }
  });
const debrisCount = (sim: Sim) =>
  sim.snapshot().entities.filter(e => e.kind === 'debris').length;

test('the shockwave breaks only surviving plates and all fragments burn out', async () => {
  const sim = await createBattle({ godMode: true, scenario: 'sector' });
  const { world } = sim;
  const plate = world.query({ with: ['shieldPlate', 'health'] })!;
  plate.health.current = 0;
  shoot(sim, CASTLE);
  world.flush();
  sim.frame();
  const start = world.time;
  expect(world.queryAll({ with: ['fracture'] })).toHaveLength(4);
  sim.frame();
  expect(debrisCount(sim)).toBe(40);
  expect(fragments(world)).toHaveLength(4);
  let count = 40;
  for (const ring of RINGS) {
    const at = start + 1000 * impactTime(ring.radius);
    while (world.time < at) {
      sim.frame();
    }
    count += 5 * (ring.segments - (ring === RINGS[0] ? 1 : 0));
    expect(debrisCount(sim)).toBe(count);
  }
  expect(world.query({ with: ['fracture'] })).toBeNull();
  expect(fragments(world)).toHaveLength(12);
  for (let i = 0; i < 270; i++) {
    sim.frame();
  }
  expect(debrisCount(sim)).toBe(0);
  await world.close();
});

test('a wrapped hit splits once, preserves momentum and leaves six harmless chips', async () => {
  const sim = await createBattle({ scenario: 'sector' });
  const { world } = sim;
  const piece = shard(sim, SECTOR.width - 1);
  piece.velocity.x = 120;
  for (let i = 0; i < 2; i++) {
    shoot(sim, { x: SECTOR.width - 3, y: 100 });
  }
  world.flush();
  sim.frame();
  expect(sim.snapshot().score).toBe(15);
  expect(world.queryAll({ with: ['bullet'] })).toHaveLength(1);
  expect(fragments(world)).toHaveLength(0);
  const chips = world.queryAll({ with: ['debris', 'velocity', 'transform'] });
  expect(chips).toHaveLength(6);
  expect(chips[0]!.transform.x).toBeCloseTo(1);
  expect(chips.reduce((sum, d) => sum + d.velocity.x, 0)).toBeCloseTo(720);
  const ship = world.query({ with: ['ship', 'transform'] })!;
  ship.transform.x = 1;
  ship.transform.y = 100;
  world.flush();
  sim.frame();
  expect(sim.snapshot().lives).toBe(3);
  await world.close();
});

test('dangerous shards respect expiry, wrap and shield protection on contact', async () => {
  const sim = await createBattle({ scenario: 'sector' });
  const { world } = sim;
  const ship = world.query({ with: ['ship', 'transform'] })!;
  ship.transform.x = 1;
  ship.transform.y = 100;
  const x = SECTOR.width - 2;
  shard(sim, x, world.time + 1);
  world.flush();
  sim.frame();
  expect(debrisCount(sim)).toBe(0);
  expect(sim.snapshot().lives).toBe(3);
  world.query({ with: ['ship'] })!.ship.invulnerable = true;
  shard(sim, x);
  world.flush();
  sim.frame();
  expect(sim.snapshot().lives).toBe(3);
  expect(debrisCount(sim)).toBe(6);
  world.query({ with: ['ship'] })!.ship.invulnerable = false;
  shard(sim, x);
  shard(sim, x);
  world.flush();
  sim.frame();
  expect(sim.snapshot().lives).toBe(2);
  expect(sim.snapshot().score).toBe(0);
  await world.close();
});

test('the last core clears live shards and cancels pending ring breaks', async () => {
  const sim = await createBattle({ scenario: 'sector' });
  shoot(sim, CASTLE);
  sim.world.flush();
  sim.frame();
  sim.frame();
  expect(debrisCount(sim)).toBeGreaterThan(0);
  shoot(sim, OUTPOST);
  sim.world.flush();
  sim.frame();
  expect(sim.snapshot().explosionAt).toBeDefined();
  expect(debrisCount(sim)).toBe(0);
  expect(sim.world.query({ with: ['fracture'] })).toBeNull();
  for (let i = 0; i < 92; i++) {
    sim.frame();
  }
  expect(sim.snapshot().wave).toBe(2);
  expect(debrisCount(sim)).toBe(0);
  await sim.world.close();
});

test('two core hits in one Frame cancel the first pending breakup', async () => {
  const sim = await createBattle({ scenario: 'sector' });
  shoot(sim, CASTLE);
  shoot(sim, OUTPOST);
  sim.world.flush();
  sim.frame();
  expect(sim.snapshot().explosionAt).toBeDefined();
  expect(sim.world.query({ with: ['fracture'] })).toBeNull();
  sim.frame();
  expect(debrisCount(sim)).toBe(0);
  await sim.world.close();
});

test('a last kill on the core release Frame leaves no newly spawned debris', async () => {
  const sim = await createBattle({ scenario: 'sector' });
  shoot(sim, CASTLE);
  sim.world.flush();
  sim.frame();
  shoot(sim, OUTPOST);
  sim.world.flush();
  sim.frame();
  expect(debrisCount(sim)).toBe(0);
  await sim.world.close();
});
