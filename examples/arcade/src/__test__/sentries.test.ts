import { expect, test } from 'bun:test';

import { HEIGHT } from '../sim/arena';
import { CASTLE, LAUNCH } from '../sim/castle';
import { LOCK_MS, sentries, spawnSentries } from '../sim/sentries';
import {
  FRAME_MS,
  type ArcadeCue,
  type ArcadeImpact,
  type Sim
} from '../sim/sim';
import { createBattle } from './battle';

const setup = async (angle = Math.PI, spin = 0) => {
  const cues: ArcadeCue[] = [];
  const impacts: ArcadeImpact[] = [];
  const sim = await createBattle({
    onCue: cue => cues.push(cue),
    onImpact: impact => impacts.push(impact),
    seed: 1
  });
  const { world } = sim;
  world.query({ with: ['mineSpawner'] })!.mineSpawner.nextAt =
    world.time + 10_000;
  spawnSentries(
    world,
    1,
    world.time,
    world.query({ with: ['castle', 'transform'] })!
  );
  world.flush();
  const guard = sentries(world)[0]!;
  guard.patrol.angle = angle;
  guard.patrol.spin = spin;
  guard.targeting.fireAt = world.time + LOCK_MS;
  world.flush();
  return { cues, impacts, sim, world };
};

const shoot = (sim: Sim) => {
  const { x, y } = sentries(sim.world)[0]!.transform;
  sim.world.create({
    bullet: { ttl: 1000 },
    collider: { radius: 2 },
    transform: { rotation: 0, x, y },
    velocity: { spin: 0, x: 0, y: 0 }
  });
  sim.world.flush();
};

test('a sentry patrols past blocked shots and locks onto the shortest wrapped route', async () => {
  const { cues, sim, world } = await setup(0, 0.56);
  // A direct line through the centre is blocked. Start on the opposite side.
  sim.frame();
  expect(sentries(world)[0]!.patrol.angle).toBeGreaterThan(0);
  expect(cues).toHaveLength(0);
  const guard = sentries(world)[0]!;
  guard.patrol.angle = -Math.PI / 2;
  guard.patrol.spin = 0;
  const ship = world.query({ with: ['ship', 'transform'] })!;
  ship.transform.x = CASTLE.x;
  ship.transform.y = HEIGHT - 50;
  world.flush();
  sim.frame();
  const lock = sim.snapshot().entities.find(e => e.kind === 'sentry')!;
  expect(lock.rotation).toBeCloseTo(-Math.PI / 2);
  expect(lock.fireAt).toBeCloseTo(world.time + LOCK_MS);
  expect(cues.map(c => c.kind)).toEqual(['lock']);
  world.query({ with: ['ship', 'transform'] })!.transform.x = LAUNCH.x;
  sentries(world)[0]!.patrol.spin = 0.56;
  world.flush();
  while (world.time + FRAME_MS < lock.fireAt!) {
    sim.frame();
  }
  expect(sim.snapshot().entities.find(e => e.kind === 'sentry')).toEqual(lock);
  expect(world.queryAll({ with: ['bullet'] })).toHaveLength(0);
  sim.frame();
  expect(cues.map(c => c.kind)).toEqual(['lock', 'bolt']);
  const bolt = world.query({ with: ['bullet', 'velocity'] })!;
  expect(bolt.bullet.hostile).toBe(true);
  expect(bolt.velocity.x).toBeCloseTo(0);
  expect(bolt.velocity.y).toBeLessThan(0);
  for (let i = 0; i < 60; i++) {
    sim.frame();
  }
  expect(sentries(world)[0]!.transform.x).toBeGreaterThan(lock.x);
  expect(
    world.query({ with: ['bullet', 'transform'] })!.transform.y
  ).toBeGreaterThan(HEIGHT - 50);
  expect(cues).toHaveLength(2);
  await world.close();
});

test('the second hit can cancel a shot on its launch Frame and only scores once', async () => {
  const { cues, impacts, sim, world } = await setup();
  sim.frame();
  const fireAt = sentries(world)[0]!.targeting.fireAt;
  shoot(sim);
  sim.frame();
  expect(sim.snapshot().entities.find(e => e.kind === 'sentry')?.hp).toBe(1);
  expect(sim.snapshot().score).toBe(0);
  while (world.time + FRAME_MS < fireAt) {
    sim.frame();
  }
  shoot(sim);
  shoot(sim);
  sim.frame();
  expect(sentries(world)).toHaveLength(0);
  expect(cues.map(c => c.kind)).toEqual(['lock']);
  expect(impacts.map(i => i.kind)).toEqual(['sentryHit', 'sentry']);
  expect(sim.snapshot().score).toBe(50);
  expect(sim.snapshot().combo?.multiplier).toBe(1);
  expect(sim.snapshot().entities.filter(e => e.kind === 'bullet')).toHaveLength(
    1
  );
  await world.close();
});

test('ramming destroys the sentry without scoring and costs a life unless shielded', async () => {
  for (const shield of [false, true]) {
    const { impacts, sim, world } = await setup();
    sim.frame();
    const { x, y } = sentries(world)[0]!.transform;
    const ship = world.query({
      maybe: ['powerUp'],
      with: ['ship', 'transform']
    })!;
    ship.transform.x = x;
    ship.transform.y = y;
    if (shield) {
      ship.powerUp = { expiresAt: world.time + 1000, kind: 'shield' };
    }
    world.flush();
    sim.frame();
    expect(sentries(world)).toHaveLength(0);
    expect(sim.snapshot().score).toBe(0);
    expect(sim.snapshot().lives).toBe(shield ? 3 : 2);
    expect(impacts[0]?.kind).toBe('sentry');
    await world.close();
  }
});

test('a lost life cancels a lock and the sentry waits out respawn protection', async () => {
  const { cues, sim, world } = await setup();
  sim.frame();
  world.create({
    bullet: { hostile: true, ttl: 1000 },
    collider: { radius: 5 },
    transform: { ...LAUNCH, rotation: 0 },
    velocity: { spin: 0, x: 0, y: 0 }
  });
  world.flush();
  sim.frame();
  expect(sim.snapshot().lives).toBe(2);
  expect(sentries(world)[0]!.targeting.locked).toBe(false);
  for (let i = 0; i < 180; i++) {
    sim.frame();
  }
  expect(sim.snapshot().invulnerable).toBe(true);
  expect(cues.map(c => c.kind)).toEqual(['lock']);
  for (let i = 0; i < 30; i++) {
    sim.frame();
  }
  expect(cues.map(c => c.kind)).toEqual(['lock', 'lock']);
  expect(sentries(world)[0]!.targeting.fireAt).toBeGreaterThan(world.time);
  await world.close();
});
