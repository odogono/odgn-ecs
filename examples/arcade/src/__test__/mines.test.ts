import { expect, test } from 'bun:test';

import { HEIGHT, WIDTH, wrappedDelta } from '../sim/arena';
import { CASTLE, LAUNCH, RINGS, SHIELD_WIDTH, TAU } from '../sim/castle';
import { FRAME_MS, RESPAWN_MS, type ArcadeImpact, type Sim } from '../sim/sim';
import { createBattle } from './battle';

const mines = (sim: Sim) =>
  sim.world.queryAll({ with: ['mine', 'transform', 'velocity', 'collider'] });

const advance = (sim: Sim, frames: number) => {
  for (let i = 0; i < frames; i++) {
    sim.frame();
  }
};

const shoot = (sim: Sim, x: number, y: number) => {
  sim.world.create({
    bullet: { ttl: 1000 },
    collider: { radius: 2 },
    transform: { rotation: 0, x, y },
    velocity: { spin: 0, x: 0, y: 0 }
  });
};

const chaser = (sim: Sim) => {
  const mine = sim.world.create({
    collider: { radius: 14 },
    mine: { castle: sim.world.query({ with: ['castle'] })!.id, homing: true },
    transform: { rotation: 0, ...LAUNCH },
    velocity: { spin: 0, x: 0, y: 0 }
  });
  sim.world.flush();
  return mine;
};

test('a mine rides each rotating plate in turn before homing outside the shields', async () => {
  const cues: string[] = [];
  const sim = await createBattle({ onCue: cue => cues.push(cue.kind) });
  for (let i = 0; i < 60 && !mines(sim).length; i++) {
    sim.frame();
  }
  const first = mines(sim)[0]!;
  expect(cues).toEqual(['mineLaunch']);
  expect(first.transform).toMatchObject(CASTLE);
  const outside =
    RINGS.at(-1)!.radius + SHIELD_WIDTH / 2 + first.collider.radius;
  const rings = sim.snapshot().rings!;
  const rides = RINGS.map(() => 0);
  let previousAngle = 0;
  for (let i = 0; i < 300; i++) {
    sim.frame();
    const { mine, transform } = mines(sim).find(e => e.id === first.id)!;
    const x = transform.x - CASTLE.x;
    const y = transform.y - CASTLE.y;
    const distance = Math.hypot(x, y);
    const angle = Math.atan2(y, x);
    expect(mine.homing).toBe(distance >= outside);
    if (mine.homing) {
      break;
    }
    if (mine.leaveAt) {
      const shape = RINGS[mine.level]!;
      expect(distance).toBeCloseTo(
        shape.radius - SHIELD_WIDTH / 2 - first.collider.radius
      );
      if (rides[mine.level]!) {
        expect(wrappedDelta(previousAngle, angle, TAU)).toBeCloseTo(
          (rings[mine.level]!.spin * FRAME_MS) / 1000,
          6
        );
      }
      rides[mine.level]!++;
    }
    previousAngle = angle;
  }
  expect(rides.every(frames => frames > 20)).toBe(true);
  advance(sim, 25);
  const chasing = mines(sim).find(e => e.id === first.id)!;
  expect(cues.filter(cue => cue === 'homing')).toHaveLength(1);
  expect(chasing.velocity.x).toBeLessThan(0);
  const state = sim.snapshot();
  expect(state.entities.find(e => e.id === first.id)).toMatchObject({
    homing: true,
    kind: 'mine'
  });
  expect(state.rings!.every(r => r.plates.every(p => p.hp === 3))).toBe(true);
  expect(state.score).toBe(0);
  await sim.world.close();
});

test('breaking a plate releases its rider and a gap skips the next ride', async () => {
  const sim = await createBattle();
  advance(sim, 65);
  const first = mines(sim)[0]!;
  expect(first.mine.leaveAt).toBeGreaterThan(sim.world.time);
  const ringAt = (index: number) =>
    sim.world.query({
      where: [['ring', 'index', index]],
      with: ['ring', 'transform']
    })!;
  const angle = Math.atan2(
    first.transform.y - CASTLE.y,
    first.transform.x - CASTLE.x
  );
  const align = (level: number) => {
    const ring = ringAt(level);
    ring.transform.rotation = angle;
    return sim.world.query({
      where: [
        ['shieldPlate', 'ring', ring.id],
        ['shieldPlate', 'index', 0]
      ],
      with: ['shieldPlate', 'health']
    })!;
  };
  const plate = align(0);
  plate.health.current = 1;
  align(1).health.current = 0;
  shoot(
    sim,
    CASTLE.x + RINGS[0].radius * Math.cos(angle),
    CASTLE.y + RINGS[0].radius * Math.sin(angle)
  );
  sim.world.flush();
  sim.frame();
  expect(mines(sim)[0]!.mine).toMatchObject({
    homing: false,
    leaveAt: 0,
    level: 1
  });
  expect(sim.snapshot().score).toBe(10);
  advance(sim, 30);
  const next = mines(sim)[0]!;
  expect(next.mine.level).toBe(2);
  expect(next.mine.leaveAt).toBeGreaterThan(sim.world.time);
  await sim.world.close();
});

test('homing takes the shortest wrapped route and stays active inside the shields', async () => {
  const sim = await createBattle();
  sim.frame();
  const mine = chaser(sim);
  const ship = sim.world.query({ with: ['ship', 'transform'] })!;
  ship.transform.x = 60;
  ship.transform.y = 100;
  mine.transform.x = WIDTH - 2;
  mine.transform.y = 100;
  mine.velocity.x = 0;
  mine.velocity.y = 0;
  advance(sim, 8);
  const wrapped = mines(sim)[0]!;
  expect(wrapped.transform.x).toBeLessThan(10);
  expect(wrapped.velocity.x).toBeGreaterThan(0);
  wrapped.transform.x = CASTLE.x;
  wrapped.transform.y = CASTLE.y;
  sim.frame();
  expect(mines(sim)[0]!.mine.homing).toBe(true);
  await sim.world.close();
});

test('two shots across a corner destroy one mine and score once', async () => {
  const impacts: ArcadeImpact[] = [];
  const sim = await createBattle({ onImpact: impact => impacts.push(impact) });
  sim.frame();
  const mine = chaser(sim);
  mine.transform.x = 3;
  mine.transform.y = 3;
  for (let i = 0; i < 2; i++) {
    shoot(sim, WIDTH - 2, HEIGHT - 2);
  }
  sim.world.flush();
  sim.frame();
  expect(mines(sim)).toHaveLength(0);
  expect(sim.snapshot().score).toBe(25);
  expect(impacts.map(i => i.kind)).toEqual(['mine']);
  expect(sim.world.queryAll({ with: ['bullet'] })).toHaveLength(1);
  await sim.world.close();
});

test('contact across an edge consumes the mine and respects respawn protection', async () => {
  const sim = await createBattle();
  sim.frame();
  const mine = chaser(sim);
  const ship = sim.world.query({ with: ['ship', 'transform'] })!;
  ship.transform.x = WIDTH - 3;
  mine.transform.x = 2;
  mine.transform.y = ship.transform.y;
  sim.frame();
  expect(mines(sim)).toHaveLength(0);
  expect(sim.snapshot().lives).toBe(2);
  expect(sim.snapshot().wreck!.x).toBeCloseTo(WIDTH - 3);
  advance(sim, Math.ceil(RESPAWN_MS / FRAME_MS) + 1);
  expect(sim.snapshot().invulnerable).toBe(true);
  chaser(sim);
  sim.frame();
  expect(mines(sim).filter(m => m.mine.homing)).toHaveLength(0);
  expect(sim.snapshot().lives).toBe(2);
  await sim.world.close();
});

test('the active mine count is capped and game over clears them', async () => {
  const sim = await createBattle();
  sim.frame();
  for (let i = 0; i < 5; i++) {
    sim.world.query({ with: ['mineSpawner'] })!.mineSpawner.nextAt = 0;
    sim.frame();
  }
  expect(mines(sim)).toHaveLength(3);
  sim.world.query({ with: ['ship'] })!.ship.lives = 0;
  advance(sim, 180);
  expect(mines(sim)).toHaveLength(0);
  await sim.world.close();
});
