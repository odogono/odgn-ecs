import { expect, test } from 'bun:test';

import { HEIGHT, WIDTH } from '../sim/arena';
import {
  BOLT_RADIUS,
  CASTLE,
  CHARGE_MS,
  CORE_RADIUS,
  LAUNCH,
  RINGS,
  getCastle
} from '../sim/castle';
import { FRAME_MS, RESPAWN_MS, type Sim } from '../sim/sim';
import { createBattle } from './battle';

const advance = (sim: Sim, ms: number) => {
  for (let i = 0; i < Math.round(ms / FRAME_MS); i++) {
    sim.frame();
  }
  return sim.snapshot();
};

const placeShot = (
  sim: Sim,
  position: { x: number; y: number },
  hostile: boolean
) => {
  sim.world.create({
    bullet: { hostile, ttl: 1000 },
    collider: { radius: hostile ? BOLT_RADIUS : 2 },
    transform: { ...position, rotation: 0 },
    velocity: { spin: 0, x: 0, y: 0 }
  });
};

const ringAt = (sim: Sim, index: number) =>
  sim.world.query({
    where: [['ring', 'index', index]],
    with: ['ring', 'transform', 'velocity']
  })!;

const firstPlate = (sim: Sim, index: number) =>
  sim.world.query({
    where: [
      ['shieldPlate', 'ring', ringAt(sim, index).id],
      ['shieldPlate', 'index', 0]
    ],
    with: ['shieldPlate', 'health', 'regeneration']
  })!;

const openLane = (sim: Sim) => {
  sim.frame();
  // Isolate bolt damage and respawn timing from the independent mine spawner.
  sim.world.query({ with: ['mineSpawner'] })!.mineSpawner.nextAt =
    sim.world.time + 10_000;
  for (const i of RINGS.keys()) {
    const ring = ringAt(sim, i);
    ring.transform.rotation = Math.PI;
    ring.velocity.spin = 0;
    firstPlate(sim, i).health.current = 0;
  }
  sim.world.flush();
};

const firstWarning = (sim: Sim) => {
  for (let i = 0; i < 60; i++) {
    sim.frame();
    const state = sim.snapshot();
    if (state.charge) {
      return state;
    }
  }
  throw new Error('Expected the castle to charge in the first second');
};

test('the castle can return fire during a brief breach under sustained fire', async () => {
  const sim = await createBattle({ seed: 2 });
  sim.frame();
  let fired = false;
  for (let i = 0; i < 150; i++) {
    sim.frame({ fire: true, thrust: false, turn: 0 });
    const state = sim.snapshot();
    const bolt = state.entities.find(e => e.kind === 'bolt');
    if (bolt) {
      expect(CASTLE.x - bolt.x).toBeCloseTo(CORE_RADIUS);
      fired = true;
      break;
    }
    if (!state.rings!.length) {
      break;
    }
  }
  expect(fired).toBe(true);
  await sim.world.close();
});

test('a sustained opening allows a second shot within a second and a half', async () => {
  const sim = await createBattle({ godMode: true });
  openLane(sim);
  const first = advance(sim, 1100);
  expect(first.entities.filter(e => e.kind === 'bolt')).toHaveLength(1);
  expect(advance(sim, 1100).entities.some(e => e.kind === 'bolt')).toBe(false);
  expect(
    advance(sim, 300).entities.filter(e => e.kind === 'bolt')
  ).toHaveLength(1);
  await sim.world.close();
});

test('the ship can dodge from rest by turning and thrusting after the warning', async () => {
  const sim = await createBattle();
  openLane(sim);
  firstWarning(sim);
  // Allow a quarter second to react, then turn through a right angle.
  expect(advance(sim, 250).entities.some(e => e.kind === 'bolt')).toBe(true);
  for (let i = 0; i < 60; i++) {
    sim.frame({ fire: false, thrust: true, turn: i < 24 ? 1 : 0 });
  }
  expect(sim.snapshot().lives).toBe(3);
  await sim.world.close();
});

test('solid shields, misaligned gaps and a plate with one hit left all block fire', async () => {
  const sim = await createBattle();
  const idle = advance(sim, 3200);
  expect(idle.lives).toBe(3);
  expect(idle.charge).toBeUndefined();
  expect(idle.entities.some(e => e.kind === 'bolt')).toBe(false);
  openLane(sim);
  ringAt(sim, 1).transform.rotation += Math.PI;
  expect(advance(sim, 500).charge).toBeUndefined();
  // The centre line is in the gap but the edge of the bolt would clip a plate.
  ringAt(sim, 1).transform.rotation =
    Math.PI + Math.PI / RINGS[1].segments - 0.01;
  expect(advance(sim, 500).charge).toBeUndefined();
  ringAt(sim, 1).transform.rotation = Math.PI;
  firstPlate(sim, 1).health.current = 1;
  const blocked = advance(sim, 500);
  expect(blocked.charge).toBeUndefined();
  expect(blocked.entities.some(e => e.kind === 'bolt')).toBe(false);
  firstPlate(sim, 1).health.current = 0;
  const clear = advance(sim, FRAME_MS);
  expect(clear.charge!.fireAt - clear.time).toBeCloseTo(CHARGE_MS);
  await sim.world.close();
});

test('a rotating plate cancels the warning and reopening requires a full charge', async () => {
  const cues: string[] = [];
  const sim = await createBattle({ onCue: cue => cues.push(cue.kind) });
  openLane(sim);
  const warning = firstWarning(sim);
  expect(warning.charge).toBeDefined();
  ringAt(sim, 2).transform.rotation += Math.PI;
  const closed = advance(sim, 400);
  expect(closed.charge).toBeUndefined();
  expect(closed.entities.map(e => e.kind)).toEqual(['ship']);
  ringAt(sim, 2).transform.rotation = Math.PI;
  const reopened = advance(sim, FRAME_MS);
  expect(reopened.charge!.fireAt - reopened.time).toBeCloseTo(CHARGE_MS);
  expect(cues).toEqual(['charge', 'charge']);
  advance(sim, CHARGE_MS + FRAME_MS);
  expect(cues).toEqual(['charge', 'charge', 'bolt']);
  await sim.world.close();
});

test('a repair on the launch Frame stops the shot', async () => {
  const sim = await createBattle();
  openLane(sim);
  const warning = firstWarning(sim);
  const plate = firstPlate(sim, 1);
  plate.health.current = 1;
  plate.regeneration.interval = warning.charge!.fireAt - warning.time;
  getCastle(sim.world)!.damagePlate(plate);
  sim.world.flush();
  const closed = advance(sim, CHARGE_MS + FRAME_MS);
  expect(closed.rings![1]!.plates[0]!.hp).toBe(1);
  expect(closed.charge).toBeUndefined();
  expect(closed.entities.map(e => e.kind)).toEqual(['ship']);
  await sim.world.close();
});

test('a plate closing after launch absorbs the bolt without taking damage', async () => {
  const sim = await createBattle();
  openLane(sim);
  expect(advance(sim, 1100).entities.some(e => e.kind === 'bolt')).toBe(true);
  firstPlate(sim, 1).health.current = 1;
  const stopped = advance(sim, 700);
  expect(stopped.entities.map(e => e.kind)).toEqual(['ship']);
  expect(stopped.rings![1]!.plates[0]!.hp).toBe(1);
  expect(stopped.score).toBe(0);
  await sim.world.close();
});

test('a single missing plate on each moving ring can give the castle a shot', async () => {
  const sim = await createBattle();
  const rings = sim.snapshot().rings!;
  openLane(sim);
  // The openings align with the ship one second into the wave.
  for (const [i, shape] of rings.entries()) {
    const ring = ringAt(sim, i);
    ring.velocity.spin = shape.spin;
    ring.transform.rotation -= shape.spin;
  }
  expect(advance(sim, 1900).lives).toBe(2);
  await sim.world.close();
});

test('the charge locks in a dodgeable direction and the bolt wraps without damaging plates', async () => {
  const sim = await createBattle();
  openLane(sim);
  const start = sim.snapshot();
  expect(start.charge).toBeUndefined();
  const warning = firstWarning(sim);
  const { angle, fireAt } = warning.charge!;
  expect(angle).toBeCloseTo(Math.PI);
  expect(fireAt - warning.time).toBeCloseTo(CHARGE_MS);
  expect(warning.entities.map(e => e.kind)).toEqual(['ship']);

  const ship = sim.world.query({ with: ['ship', 'transform'] })!;
  ship.transform.y += 200;
  expect(advance(sim, CHARGE_MS / 2).charge).toEqual(warning.charge);
  const fired = advance(sim, CHARGE_MS);
  const bolt = fired.entities.find(e => e.kind === 'bolt')!;
  expect(fired.charge).toBeUndefined();
  expect(bolt.rotation).toBeCloseTo(angle);
  expect(bolt.x).toBeLessThan(CASTLE.x);

  const missed = advance(sim, 4100);
  const wrapped = missed.entities.find(e => e.id === bolt.id)!;
  expect(wrapped.y).toBeCloseTo(CASTLE.y);
  expect(wrapped.x).toBeGreaterThan(WIDTH - 100);
  expect(missed.lives).toBe(3);
  expect(missed.score).toBe(0);
  expect(missed.rings).toEqual(start.rings);
  const next = advance(sim, 1400);
  expect(next.charge).toBeUndefined();
  expect(next.entities.some(e => e.id === bolt.id)).toBe(false);
  await sim.world.close();
});

test('castle fire costs one life and respects respawn protection', async () => {
  const sim = await createBattle();
  openLane(sim);
  const hit = advance(sim, 1900);
  expect(hit.lives).toBe(2);
  expect(hit.entities).toEqual([]);
  expect(hit.wreck).toBeDefined();
  expect(hit.invulnerable).toBe(false);
  const readyAt = hit.wreck!.time + RESPAWN_MS;
  while (sim.world.time + FRAME_MS < readyAt) {
    sim.frame({ fire: true, thrust: true, turn: 1 });
  }
  const rebuilding = sim.snapshot();
  expect(rebuilding.charge).toBeUndefined();
  expect(rebuilding.entities).toEqual([]);
  sim.frame({ fire: false, thrust: false, turn: 0 });
  const returned = sim.snapshot();
  expect(returned.wreck).toBeUndefined();
  expect(returned.invulnerable).toBe(true);
  expect(returned.entities).toMatchObject([
    { kind: 'ship', rotation: 0, ...LAUNCH }
  ]);
  expect(
    sim.world.query({ with: ['ship', 'velocity'] })!.velocity
  ).toMatchObject({ x: 0, y: 0 });
  placeShot(sim, LAUNCH, true);
  sim.world.flush();
  sim.frame();
  expect(sim.snapshot().lives).toBe(2);
  expect(sim.snapshot().entities).toHaveLength(1);
  expect(advance(sim, 1950).invulnerable).toBe(true);
  expect(advance(sim, 80).invulnerable).toBe(false);
  expect(advance(sim, 700).lives).toBe(1);
  await sim.world.close();
});

test('a hostile bolt can hit across a corner', async () => {
  const sim = await createBattle();
  sim.frame();
  const ship = sim.world.query({ with: ['ship', 'transform'] })!;
  ship.transform.x = 3;
  ship.transform.y = 4;
  placeShot(sim, { x: WIDTH - 5, y: HEIGHT - 5 }, true);
  sim.world.flush();
  sim.frame();
  expect(sim.snapshot().lives).toBe(2);
  await sim.world.close();
});

test('destroying the core cancels a charge and takes priority over a simultaneous bolt hit', async () => {
  const sim = await createBattle();
  openLane(sim);
  expect(firstWarning(sim).charge).toBeDefined();
  placeShot(sim, LAUNCH, true);
  placeShot(sim, CASTLE, false);
  sim.world.flush();
  sim.frame();
  const blast = sim.snapshot();
  expect(blast.charge).toBeUndefined();
  expect(blast.score).toBe(500);
  expect(blast.lives).toBe(3);
  expect(advance(sim, 1000).entities.map(e => e.kind)).toEqual(['ship']);
  await sim.world.close();
});

test('a shot in flight can win the wave without rebuilding the ship during the blast', async () => {
  const sim = await createBattle();
  const ship = sim.world.query({ with: ['ship', 'transform'] })!;
  placeShot(sim, ship.transform, true);
  sim.world.create({
    bullet: { ttl: 1000 },
    collider: { radius: 2 },
    transform: { rotation: 0, x: CASTLE.x - CORE_RADIUS - 15, y: CASTLE.y },
    velocity: { spin: 0, x: 600, y: 0 }
  });
  sim.world.flush();
  sim.frame();
  expect(sim.snapshot().lives).toBe(2);
  expect(sim.snapshot().wreck).toBeDefined();
  sim.frame();
  expect(sim.snapshot().score).toBe(500);
  const blast = advance(sim, RESPAWN_MS);
  expect(blast.explosionAt).toBeDefined();
  expect(blast.entities).toHaveLength(0);
  const next = advance(sim, 100);
  expect(next.wave).toBe(2);
  expect(next.lives).toBe(2);
  expect(next.wreck).toBeUndefined();
  expect(next.entities.map(e => e.kind)).toEqual(['ship']);
  await sim.world.close();
});
