import { expect, test } from 'bun:test';

import { HEIGHT, WIDTH } from '../sim/arena';
import { CASTLE, LAUNCH, RINGS } from '../sim/castle';
import { CHAIN_MS, POWER_MS, pickups, type Power } from '../sim/rewards';
import { FRAME_MS, type Sim } from '../sim/sim';
import { createBattle } from './battle';

const still = { spin: 0, x: 0, y: 0 };
const fire = { fire: true, thrust: false, turn: 0 };

const shot = (sim: Sim, position: { x: number; y: number }, hostile = false) =>
  sim.world.create({
    bullet: { hostile, ttl: 1000 },
    collider: { radius: 2 },
    transform: { ...position, rotation: 0 },
    velocity: { ...still }
  });

const pickup = (sim: Sim, kind: Power, position = LAUNCH) => {
  sim.world.create({
    collider: { radius: 17 },
    powerUp: { expiresAt: sim.world.time + 1000, kind },
    transform: { ...position, rotation: 0 },
    velocity: { ...still }
  });
};

const mineHit = (sim: Sim) => {
  const pos = { x: 200, y: 100 };
  sim.world.create({
    collider: { radius: 14 },
    mine: { castle: sim.world.query({ with: ['castle'] })!.id, homing: true },
    transform: { ...pos, rotation: 0 },
    velocity: { ...still }
  });
  shot(sim, pos);
};

const breakPlate = (sim: Sim) => {
  const ring = sim.world.query({
    where: [['ring', 'index', 2]],
    with: ['ring', 'velocity', 'transform']
  })!;
  ring.transform.rotation = 0;
  const plate = sim.world.query({
    where: [
      ['shieldPlate', 'ring', ring.id],
      ['shieldPlate', 'index', 0]
    ],
    with: ['shieldPlate', 'health']
  })!;
  plate.health.current = 1;
  shot(sim, { x: CASTLE.x + RINGS[2].radius, y: CASTLE.y });
};

test('plate breaks and mine kills share one chain, capped at five and paid out on the core', async () => {
  const sim = await createBattle();
  breakPlate(sim);
  sim.world.flush();
  sim.frame();
  expect(sim.snapshot().score).toBe(10);
  expect(sim.snapshot().combo).toEqual({
    expiresAt: sim.world.time + CHAIN_MS,
    multiplier: 1
  });
  const [drop] = pickups(sim.world);
  expect(drop!.powerUp.kind).toBe('twin');
  expect(
    sim.world.query({ entity: drop!, with: ['velocity'] })!.velocity.x
  ).toBeGreaterThan(0);
  for (let i = 0; i < 5; i++) {
    mineHit(sim);
  }
  sim.world.flush();
  sim.frame();
  expect(sim.snapshot().combo!.multiplier).toBe(5);
  const total = 10 + 25 * (2 + 3 + 4 + 5 + 5);
  expect(sim.snapshot().score).toBe(total);
  shot(sim, CASTLE);
  sim.world.flush();
  sim.frame();
  const blast = sim.snapshot();
  expect(blast.corePoints).toBe(2500);
  expect(blast.score).toBe(total + 2500);
  expect(blast.combo).toBeUndefined();
  expect(pickups(sim.world)).toHaveLength(0);
  await sim.world.close();
});

test('an expired chain and missed pickup disappear, the next kill pays base points', async () => {
  const sim = await createBattle();
  mineHit(sim);
  pickup(sim, 'shield', { x: 20, y: 10 });
  sim.world.flush();
  sim.frame();
  const deadline = sim.snapshot().combo!.expiresAt;
  while (sim.world.time < deadline) {
    sim.frame();
  }
  expect(sim.snapshot().combo).toBeUndefined();
  expect(pickups(sim.world)).toHaveLength(0);
  mineHit(sim);
  sim.world.flush();
  sim.frame();
  expect(sim.snapshot().score).toBe(50);
  await sim.world.close();
});

test('a wrapped pickup gives twin shots, then rapid fire replaces it and expires', async () => {
  const cues: string[] = [];
  const sim = await createBattle({ onCue: c => cues.push(c.kind) });
  const ship = sim.world.query({ with: ['ship', 'transform'] })!;
  ship.transform.x = 4;
  ship.transform.y = 3;
  pickup(sim, 'twin', { x: WIDTH - 3, y: HEIGHT - 2 });
  sim.world.flush();
  sim.frame();
  expect(sim.snapshot().powerUp).toEqual({
    expiresAt: sim.world.time + POWER_MS.twin,
    kind: 'twin'
  });
  expect(pickups(sim.world)).toHaveLength(0);
  sim.frame(fire);
  expect(sim.snapshot().entities.filter(e => e.kind === 'bullet')).toHaveLength(
    2
  );
  pickup(sim, 'rapid', { x: 4, y: 3 });
  sim.world.flush();
  sim.frame();
  expect(sim.snapshot().powerUp!.kind).toBe('rapid');
  expect(cues).toEqual(['pickup', 'shot', 'pickup']);
  const player = sim.world.query({ with: ['ship', 'powerUp'] })!;
  player.ship.cooldown = 0;
  player.powerUp.expiresAt = sim.world.time + FRAME_MS * 6;
  sim.world.flush();
  for (let i = 0; i < 5; i++) {
    sim.frame(fire);
  }
  expect(sim.snapshot().entities.filter(e => e.kind === 'bullet')).toHaveLength(
    4
  );
  sim.frame();
  sim.frame();
  expect(sim.snapshot().powerUp).toBeUndefined();
  await sim.world.close();
});

test('shield protects immediately and death clears the chain and active power', async () => {
  const sim = await createBattle();
  pickup(sim, 'shield');
  shot(sim, LAUNCH, true);
  mineHit(sim);
  sim.world.flush();
  sim.frame();
  expect(sim.snapshot().lives).toBe(3);
  expect(sim.snapshot().invulnerable).toBe(false);
  expect(sim.snapshot().powerUp!.kind).toBe('shield');
  pickup(sim, 'rapid');
  shot(sim, LAUNCH, true);
  sim.world.flush();
  sim.frame();
  expect(sim.snapshot().lives).toBe(2);
  expect(sim.snapshot().powerUp).toBeUndefined();
  expect(sim.snapshot().combo).toBeUndefined();
  await sim.world.close();
});

test('wave changes pause the boost and discard even a same-frame drop', async () => {
  const sim = await createBattle();
  pickup(sim, 'twin');
  breakPlate(sim);
  shot(sim, CASTLE);
  sim.world.flush();
  sim.frame();
  expect(pickups(sim.world)).toHaveLength(0);
  while (sim.snapshot().wave === 1) {
    sim.frame();
  }
  const wave = sim.snapshot();
  expect(wave.powerUp!.expiresAt - wave.launchAt!).toBeCloseTo(
    POWER_MS.twin,
    -2
  );
  await sim.world.close();
});
