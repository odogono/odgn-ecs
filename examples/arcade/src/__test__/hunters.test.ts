import { expect, test } from 'bun:test';

import { SECTOR, distanceTo, type Position } from '../sim/arena';
import { LAUNCH } from '../sim/castle';
import { HUNTER_LOCK_MS, hunters } from '../sim/hunters';
import {
  FRAME_MS,
  type ArcadeCue,
  type ArcadeImpact,
  type Sim
} from '../sim/sim';
import { createBattle } from './battle';

const setup = async (linkedPractice = false) => {
  const cues: ArcadeCue[] = [];
  const impacts: ArcadeImpact[] = [];
  const sim = await createBattle({
    onCue: cue => cues.push(cue),
    onImpact: impact => impacts.push(impact),
    practice: linkedPractice ? 'linked' : undefined,
    scenario: 'sector'
  });
  const { world } = sim;
  const squad = () => world.query({ with: ['squadron', 'transform'] })!;
  const move = (x: number, y: number) => {
    const ship = world.query({ with: ['ship', 'transform'] })!;
    ship.transform.x = x;
    ship.transform.y = y;
    world.flush();
  };
  return { cues, impacts, move, sim, squad, world };
};

const shoot = (sim: Sim, { x, y }: Position) => {
  sim.world.create({
    bullet: { ttl: 1000 },
    collider: { radius: 2 },
    transform: { rotation: 0, x, y },
    velocity: { spin: 0, x: 0, y: 0 }
  });
};

test('three hunters hold a V through a wrapped patrol, outside classic play', async () => {
  const classic = await createBattle();
  expect(hunters(classic.world)).toHaveLength(0);
  await classic.world.close();
  const { cues, sim, squad, world } = await setup(true);
  expect(sim.snapshot().entities.filter(e => e.kind === 'hunter')).toHaveLength(
    3
  );
  const group = squad();
  expect(group.transform.x).toBeLessThan(100);
  for (let i = 0; i < 90; i++) {
    sim.frame();
  }
  const flight = hunters(world);
  expect(flight.map(f => f.hunter.wing).sort()).toEqual([-1, 0, 1]);
  const lead = flight.find(f => !f.hunter.wing)!;
  expect(lead.transform.x).toBeGreaterThan(SECTOR.width - 300);
  for (const member of flight) {
    expect(member.hunter.squadron).toBe(group.id);
    if (member.hunter.wing) {
      expect(distanceTo(member.transform, lead.transform, SECTOR)).toBeCloseTo(
        Math.hypot(72, 65),
        0
      );
    }
  }
  expect(cues.some(c => c.kind === 'intercept')).toBe(false);
  await world.close();
});

test('hunters intercept across a seam, stagger straight firing passes and break away', async () => {
  const { cues, move, sim, squad, world } = await setup(true);
  move(SECTOR.width - 355, 5);
  for (let i = 0; i < 40; i++) {
    sim.frame();
  }
  expect(squad().squadron.engaged).toBe(true);
  expect(cues.filter(c => c.kind === 'intercept')).toHaveLength(1);
  const lock = sim
    .snapshot()
    .entities.find(e => e.kind === 'hunter' && e.fireAt)!;
  expect(lock.fireAt).toBeCloseTo(
    cues.find(c => c.kind === 'lock')!.time + HUNTER_LOCK_MS
  );
  expect(Math.cos(lock.rotation)).toBeLessThan(0);
  while (world.time < lock.fireAt!) {
    sim.frame();
  }
  const fighter = hunters(world).find(f => f.id === lock.id)!;
  expect(fighter.hunter.breakUntil).toBeGreaterThan(world.time);
  const bolt = world.query({ with: ['bullet', 'transform', 'velocity'] })!;
  expect(bolt.bullet.hostile).toBe(true);
  expect(bolt.transform.rotation).toBeCloseTo(lock.rotation);
  sim.frame();
  const speed = world.query({ with: ['bullet', 'velocity'] })!.velocity;
  expect(Math.hypot(speed.x, speed.y)).toBeCloseTo(360);
  for (let i = 0; i < 32; i++) {
    sim.frame();
  }
  const locks = cues.filter(c => c.kind === 'lock');
  expect(locks).toHaveLength(2);
  expect(locks[1]!.time - locks[0]!.time).toBeGreaterThanOrEqual(900);
  expect(sim.snapshot().lives).toBe(3);
  for (let i = 0; i < 16; i++) {
    sim.frame();
  }
  expect(sim.snapshot().lives).toBe(2);
  expect(squad().squadron.engaged).toBe(false);
  expect(hunters(world).every(f => !f.targeting.locked)).toBe(true);
  await world.close();
});

test('shooting the leader on its firing Frame cancels its bolt and the wings survive', async () => {
  const { cues, impacts, move, sim, squad, world } = await setup();
  const { x, y } = squad().transform;
  move(x - 380, y);
  for (let i = 0; i < 40; i++) {
    sim.frame();
  }
  const lead = hunters(world).find(f => !f.hunter.wing)!;
  expect(lead.targeting.locked).toBe(true);
  const fireAt = lead.targeting.fireAt;
  while (world.time + FRAME_MS < fireAt) {
    sim.frame();
  }
  const pos = hunters(world).find(f => !f.hunter.wing)!.transform;
  shoot(sim, pos);
  shoot(sim, pos);
  world.flush();
  sim.frame();
  expect(cues.some(c => c.kind === 'bolt')).toBe(false);
  expect(impacts.map(i => i.kind)).toEqual(['hunter']);
  expect(sim.snapshot().score).toBe(75);
  expect(hunters(world)).toHaveLength(2);
  expect(squad().squadron.engaged).toBe(true);
  for (const f of hunters(world)) {
    shoot(sim, f.transform);
  }
  world.flush();
  sim.frame();
  expect(hunters(world)).toHaveLength(0);
  expect(squad()).toBeFalsy();
  expect(sim.snapshot().score).toBe(75 * (1 + 2 + 3));
  await world.close();
});

test('a patrol reforms after escape and survives until the last castle falls', async () => {
  const { move, sim, squad, world } = await setup();
  const { x, y } = squad().transform;
  move(x - 380, y);
  for (let i = 0; i < 40; i++) {
    sim.frame();
  }
  expect(hunters(world).some(f => f.targeting.locked)).toBe(true);
  move(LAUNCH.x, LAUNCH.y);
  for (let i = 0; i < 300; i++) {
    sim.frame();
  }
  expect(squad().squadron.engaged).toBe(false);
  const flight = hunters(world);
  const lead = flight.find(f => !f.hunter.wing)!;
  for (const f of flight) {
    expect(f.targeting.locked).toBe(false);
    if (f.hunter.wing) {
      expect(distanceTo(lead.transform, f.transform, SECTOR)).toBeLessThan(110);
    }
  }
  const cores = sim.snapshot().castles!;
  for (const core of cores) {
    shoot(sim, core);
    world.flush();
    sim.frame();
    expect(hunters(world)).toHaveLength(core === cores[0] ? 3 : 0);
  }
  expect(squad()).toBeFalsy();
  for (let i = 0; i < 92; i++) {
    sim.frame();
  }
  expect(hunters(world)).toHaveLength(3);
  await world.close();
});

test('ramming a hunter destroys it with no points and respects the shield', async () => {
  for (const shield of [true, false]) {
    const { move, sim, world } = await setup();
    const { x, y } = hunters(world)[0]!.transform;
    move(x, y);
    if (shield) {
      world.query({ maybe: ['powerUp'], with: ['ship'] })!.powerUp = {
        expiresAt: world.time + 1000,
        kind: 'shield'
      };
      world.flush();
    }
    sim.frame();
    expect(sim.snapshot().lives).toBe(shield ? 3 : 2);
    expect(sim.snapshot().score).toBe(0);
    expect(hunters(world)).toHaveLength(2);
    await world.close();
  }
});
