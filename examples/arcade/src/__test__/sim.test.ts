import { describe, expect, test } from 'bun:test';

import {
  BOLT_RADIUS,
  CASTLE,
  INTRO_MS,
  LAUNCH,
  LAUNCH_SPEED,
  RINGS,
  SHIELD_WIDTH,
  TAU,
  getCastle,
  halfArc
} from '../sim/castle';
import { FRAME_MS, RESPAWN_MS, createSim, type ArcadeImpact } from '../sim/sim';
import { createBattle } from './battle';

const PLATE_HP = 3;
const REPAIR_MS = 4000;
const spins = [0.48, -0.34, 0.23];

const input = (i: number) => ({
  fire: true,
  thrust: i % 120 < 20,
  turn: Math.sin(i / 50)
});

const play = async (
  seed: number,
  frames: number,
  scenario: 'castle' | 'asteroids' = 'castle'
) => {
  const sim = await createSim({ scenario, seed });
  for (let i = 0; i < frames; i++) {
    sim.frame(input(i));
  }
  const snapshot = sim.snapshot();
  await sim.world.close();
  return snapshot;
};

describe('arcade sim', () => {
  test('a new game uses private memory by default', async () => {
    const sim = await createSim();
    try {
      expect(sim.world.store.backend.name).toBe('memory');
    } finally {
      await sim.world.close();
    }
  });

  test('the same seed and input give the same World', async () => {
    expect(await play(7, 300)).toEqual(await play(7, 300));
  });

  test('the asteroid benchmark still starts its first wave', async () => {
    const sim = await createSim({ scenario: 'asteroids', seed: 1 });
    sim.frame();
    const s = sim.snapshot();
    expect(s.wave).toBe(1);
    expect(s.entities.filter(e => e.kind === 'asteroid')).toHaveLength(4);
  });

  test('a Frame advances World time by one Frame', async () => {
    const sim = await createSim({ seed: 1 });
    sim.frame();
    sim.frame();
    expect(sim.world.time).toBeCloseTo(2 * FRAME_MS);
  });

  test('a bullet that hits an asteroid scores', async () => {
    expect((await play(3, 600, 'asteroids')).score).toBeGreaterThan(0);
  });
});

describe('castle', () => {
  test('the ship flies up the left side and combat waits for landing', async () => {
    const cues: string[] = [];
    const sim = await createSim({ onCue: cue => cues.push(cue.kind) });
    const held = { fire: true, thrust: true, turn: 1 };
    sim.frame(held);
    const { launchAt, time } = sim.snapshot();
    expect(launchAt).toBeCloseTo(time + INTRO_MS);
    while (sim.world.time + FRAME_MS < launchAt!) {
      sim.frame(held);
    }
    const before = sim.snapshot();
    expect(before.entities).toHaveLength(1);
    expect(before.entities[0]).toMatchObject({
      kind: 'ship',
      rotation: -Math.PI / 2,
      x: LAUNCH.x
    });
    expect(before.charge).toBeUndefined();
    expect(cues).toEqual([]);
    expect(before.score).toBe(0);
    sim.frame({ fire: false, thrust: false, turn: 0 });
    const ship = sim.world.query({ with: ['ship', 'transform', 'velocity'] })!;
    expect(ship.transform.x).toBeLessThan(CASTLE.x);
    // The first active Frame can fall a fraction of a tick past launch.
    const landingY =
      LAUNCH.y - (LAUNCH_SPEED * (sim.world.time - launchAt!)) / 1000;
    expect(ship.transform.y).toBeCloseTo(landingY);
    expect(ship.velocity).toMatchObject({ x: 0, y: -LAUNCH_SPEED });
    expect(ship.transform.y).toBeLessThan(before.entities[0]!.y);
    for (let i = 0; i < 60; i++) {
      sim.frame();
    }
    const coasting = sim.snapshot().entities.find(e => e.kind === 'ship')!;
    expect(coasting.rotation).toBeCloseTo(-Math.PI / 2);
    expect(coasting.x).toBeCloseTo(LAUNCH.x);
    expect(coasting.y).toBeCloseTo(landingY - LAUNCH_SPEED);
    sim.frame(held);
    sim.frame(held);
    expect(cues.filter(cue => cue === 'shot')).toHaveLength(1);
    expect(sim.snapshot().entities.some(e => e.kind === 'bullet')).toBe(true);
    await sim.world.close();
  });

  test('turning and coasting across a wrap preserve both velocity components', async () => {
    const sim = await createBattle();
    const ship = sim.world.query({ with: ['ship', 'transform', 'velocity'] })!;
    ship.transform.x = 20;
    ship.transform.y = 50;
    ship.velocity.x = -140;
    ship.velocity.y = 30;
    for (let i = 0; i < 120; i++) {
      sim.frame({ fire: false, thrust: false, turn: 1 });
    }
    const after = sim.world.query({ with: ['ship', 'transform', 'velocity'] })!;
    expect(after.velocity).toMatchObject({ x: -140, y: 30 });
    expect(after.transform.x).toBeCloseTo(1340);
    expect(after.transform.y).toBeCloseTo(110);
    await sim.world.close();
  });

  test('the ship faces three full rings that spin independently', async () => {
    const sim = await createBattle();
    sim.frame();
    const start = sim.snapshot();
    expect(start.entities).toHaveLength(1);
    expect(start.entities[0]).toMatchObject({
      kind: 'ship',
      rotation: 0,
      ...LAUNCH
    });
    expect(start.rings).toHaveLength(3);
    const { world } = sim;
    const core = world.query({ with: ['castle', 'transform', 'health'] })!;
    expect(core.transform).toMatchObject(CASTLE);
    const rings = world.queryAll({
      orderBy: [['ring', 'index']],
      with: ['ring', 'transform', 'velocity']
    });
    expect(rings).toHaveLength(3);
    expect(
      world.queryAll({ with: ['shieldPlate', 'health', 'regeneration'] })
    ).toHaveLength(42);
    for (const [i, ring] of rings.entries()) {
      expect(ring.ring.castle).toBe(core.id);
      expect(ring.velocity.spin).toBe(spins[i]!);
      const plates = world.queryAll({
        orderBy: [['shieldPlate', 'index']],
        where: [['shieldPlate', 'ring', ring.id]],
        with: ['shieldPlate', 'health', 'regeneration']
      });
      expect(plates).toHaveLength(RINGS[i]!.segments);
      for (const [index, plate] of plates.entries()) {
        expect(plate.shieldPlate.index).toBe(index);
        expect(plate.health).toMatchObject({
          current: PLATE_HP,
          max: PLATE_HP
        });
        expect(plate.regeneration).toMatchObject({
          interval: REPAIR_MS,
          nextAt: 0
        });
      }
    }
    sim.frame();
    const next = sim.snapshot();
    for (const [i, ring] of RINGS.entries()) {
      expect(start.rings![i]!.plates).toHaveLength(ring.segments);
      expect(start.rings![i]!.plates.every(p => p.hp === PLATE_HP)).toBe(true);
      expect(next.rings![i]!.angle - start.rings![i]!.angle).toBeCloseTo(
        (spins[i]! * FRAME_MS) / 1000,
        6
      );
    }
    await sim.world.close();
  });

  test('a destroyed plate leaves a rotating opening and the ends still collide', async () => {
    const sim = await createBattle();
    sim.frame();
    const { world } = sim;
    const ring = world.query({
      where: [['ring', 'index', 0]],
      with: ['ring', 'transform']
    })!;
    ring.transform.rotation = 0;
    const plates = world.queryAll({
      orderBy: [['shieldPlate', 'index']],
      where: [['shieldPlate', 'ring', ring.id]],
      with: ['shieldPlate', 'health']
    });
    const first = plates[0]!;
    for (const plate of plates.slice(1)) {
      plate.health.current = 0;
    }
    const { radius, segments } = RINGS[0];
    const hit = (angle: number, size: number) =>
      getCastle(world)!.hit(
        {
          x: CASTLE.x + radius * Math.cos(angle),
          y: CASTLE.y + radius * Math.sin(angle)
        },
        size
      )?.plate?.id;
    first.health.current = 1;
    expect(hit(0, 2)).toBe(first.id);
    expect(hit(TAU - Math.PI / segments - 0.05, 14)).toBe(first.id);
    ring.transform.rotation = Math.PI / 2;
    expect(hit(0, 2)).toBeUndefined();
    expect(hit(Math.PI / 2, 2)).toBe(first.id);
    first.health.current = 0;
    expect(hit(Math.PI / 2, 2)).toBeUndefined();
    await sim.world.close();
  });

  test('shots crossing the plate midline reflect sparks from their entry faces', async () => {
    const impacts: ArcadeImpact[] = [];
    const sim = await createBattle({
      onImpact: impact => impacts.push(impact)
    });
    sim.frame();
    const ring = sim.world.query({
      where: [['ring', 'index', 0]],
      with: ['ring', 'transform', 'velocity']
    })!;
    ring.transform.rotation = 0;
    ring.velocity.spin = 0;
    const x = CASTLE.x + RINGS[0].radius;
    // Both shots cross the midline in one Frame. The player's angled shot
    // also carries a tangential velocity that the reflection should preserve.
    sim.world.create({
      bullet: { ttl: 1000 },
      collider: { radius: 2 },
      transform: { rotation: 0, x: x + 9, y: CASTLE.y - 5 },
      velocity: { spin: 0, x: -600, y: 300 }
    });
    sim.world.create({
      bullet: { hostile: true, ttl: 1000 },
      collider: { radius: BOLT_RADIUS },
      transform: { rotation: 0, x: x - 12, y: CASTLE.y },
      velocity: { spin: 0, x: 900, y: 0 }
    });
    sim.world.flush();
    sim.frame();
    expect(impacts).toHaveLength(2);
    const [outside, inside] = impacts;
    if (outside?.kind !== 'hit' || inside?.kind !== 'hit') {
      throw new Error('Expected both shots to hit the plate');
    }
    expect(outside.x).toBeCloseTo(x + SHIELD_WIDTH / 2);
    expect(outside.normal).toBeCloseTo(0);
    expect(outside.deflection).toBeCloseTo(Math.atan2(300, 600));
    expect(inside.x).toBeCloseTo(x - SHIELD_WIDTH / 2);
    expect(Math.abs(inside.normal)).toBeCloseTo(Math.PI);
    expect(inside.deflection).toBeCloseTo(0);
    await sim.world.close();
  });

  test('three hits break the same moving plate and only the last scores', async () => {
    const impacts: ArcadeImpact[] = [];
    const sim = await createBattle({
      onImpact: impact => impacts.push(impact)
    });
    sim.frame();
    const inner = () => sim.snapshot().rings![0]!;
    const { world } = sim;
    const plate = world.query({
      orderBy: [
        ['shieldPlate', 'ring'],
        ['shieldPlate', 'index']
      ],
      with: ['shieldPlate', 'health']
    })!;
    for (const remaining of [2, 1, 0]) {
      const { angle } = inner();
      sim.world.create({
        bullet: { ttl: 1000 },
        collider: { radius: 2 },
        transform: {
          rotation: 0,
          x: CASTLE.x + Math.cos(angle) * RINGS[0].radius,
          y: CASTLE.y + Math.sin(angle) * RINGS[0].radius
        },
        velocity: { spin: 0, x: 0, y: 0 }
      });
      sim.world.flush();
      sim.frame();
      expect(inner().plates[0]).toEqual({
        hp: remaining,
        max: PLATE_HP,
        repairAt: sim.world.time + REPAIR_MS
      });
      expect(inner().plates[1]!.hp).toBe(PLATE_HP);
      expect(
        world.query({ entity: plate, with: ['health'] })!.health.current
      ).toBe(remaining);
      expect(
        world.queryAll({
          where: [['event', 'type', 'shield:repair']],
          with: ['event']
        })
      ).toHaveLength(1);
      expect(sim.snapshot().score).toBe(remaining ? 0 : 10);
      expect(sim.snapshot().entities.some(e => e.kind === 'bullet')).toBe(
        false
      );
      for (let i = 0; i < 30; i++) {
        sim.frame();
      }
    }
    expect(impacts.map(i => i.kind)).toEqual(['hit', 'hit', 'break']);
    for (const { x, y } of impacts) {
      expect(
        Math.abs(Math.hypot(x - CASTLE.x, y - CASTLE.y) - RINGS[0].radius)
      ).toBeCloseTo(SHIELD_WIDTH / 2);
    }
    // The first two hits' deadlines have passed, but the last hit reset the timer.
    const deadline = inner().plates[0]!.repairAt;
    while (sim.world.time + FRAME_MS < deadline) {
      sim.frame();
    }
    expect(inner().plates[0]!.hp).toBe(0);
    expect(
      world
        .queryAll({
          where: [['health', 'current', 0]],
          with: ['shieldPlate', 'health']
        })
        .map(e => e.id)
    ).toEqual([plate.id]);
    sim.frame();
    expect(inner().plates[0]!.hp).toBe(1);
    expect(
      world.query({ entity: plate, with: ['health'] })!.health.current
    ).toBe(1);
    expect(sim.snapshot().score).toBe(10);
    await sim.world.close();
  });

  test('repairs wait for the ship, recharge in place and stop at full health', async () => {
    const sim = await createBattle();
    sim.frame();
    const { world } = sim;
    const ring = world.query({
      where: [['ring', 'index', 0]],
      with: ['ring', 'transform', 'velocity']
    })!;
    ring.transform.rotation = 0;
    ring.velocity.spin = 0;
    const plate = world.query({
      where: [
        ['shieldPlate', 'ring', ring.id],
        ['shieldPlate', 'index', 0]
      ],
      with: ['shieldPlate', 'health', 'regeneration']
    })!;
    const target = getCastle(world)!;
    plate.regeneration.interval = FRAME_MS;
    for (let i = 0; i < PLATE_HP; i++) {
      target.damagePlate(plate);
    }
    const ship = world.query({ with: ['ship', 'transform'] })!;
    ship.transform.x = CASTLE.x + RINGS[0].radius;
    ship.transform.y = CASTLE.y;
    world.flush();
    sim.frame();
    expect(sim.snapshot().lives).toBe(3);
    expect(sim.snapshot().rings![0]!.plates[0]!.hp).toBe(0);
    world.query({ with: ['ship', 'transform'] })!.transform.x = LAUNCH.x;
    for (const hp of [1, 2, 3, 3]) {
      sim.frame();
      expect(
        world.query({ entity: plate, with: ['health'] })!.health.current
      ).toBe(hp);
    }
    expect(sim.snapshot().rings![0]!.plates[0]!.repairAt).toBe(0);
    expect(
      world.queryAll({
        where: [['event', 'type', 'shield:repair']],
        with: ['event']
      })
    ).toHaveLength(0);
    await sim.world.close();
  });

  test('a plate hit and core hit in one Frame leave no repair Event behind', async () => {
    const sim = await createBattle();
    sim.frame();
    for (const x of [CASTLE.x + RINGS[0].radius, CASTLE.x]) {
      sim.world.create({
        bullet: { ttl: 1000 },
        collider: { radius: 2 },
        transform: { rotation: 0, x, y: CASTLE.y },
        velocity: { spin: 0, x: 0, y: 0 }
      });
    }
    sim.world.flush();
    sim.frame();
    expect(
      sim.world.queryAll({ with: ['event'] }).map(e => e.event.type)
    ).toEqual(['wave:start']);
    await sim.world.close();
  });

  test('shots break shields, clear the core and leave the next wave intact', async () => {
    const sim = await createBattle();
    sim.frame();
    const fire = { fire: true, thrust: false, turn: 0 };
    let state = sim.snapshot();
    for (let i = 0; i < 600 && state.rings!.length; i++) {
      sim.frame(fire);
      state = sim.snapshot();
    }
    expect(state.lives).toBe(3);
    expect(state.rings).toEqual([]);
    const destroyedAt = state.time;
    expect(state.explosionAt).toBe(destroyedAt);
    const nextWave = sim.world.query({ with: ['event', 'explosion'] })!;
    expect(nextWave.event.at - destroyedAt).toBeCloseTo(1500);
    for (const component of [
      'castle',
      'mineSpawner',
      'mine',
      'shieldPlate',
      'ring',
      'health',
      'regeneration'
    ] as const) {
      expect(sim.world.queryAll({ with: [component] })).toHaveLength(0);
    }
    expect(
      sim.world.queryAll({ with: ['event'] }).map(e => e.event.type)
    ).toEqual(['wave:start']);
    expect(state.score).toBeGreaterThanOrEqual(530);
    expect(state.entities.map(e => e.kind)).toEqual(['ship']);
    for (let i = 0; i < 100 && state.wave === 1; i++) {
      expect(state.explosionAt).toBe(destroyedAt);
      sim.frame(fire);
      state = sim.snapshot();
    }
    expect(state.wave).toBe(2);
    expect(state.launchAt).toBeCloseTo(state.time + INTRO_MS);
    expect(state.explosionAt).toBeUndefined();
    expect(sim.world.query({ with: ['explosion'] })).toBeNull();
    // Vortex trades a hit point on its outer plates for speed.
    for (const [i, ring] of state.rings!.entries()) {
      const hp = i === 2 ? 2 : 3;
      expect(ring.spin).toBeLessThan(0);
      expect(ring.plates).toEqual(
        Array.from({ length: RINGS[i]!.segments }, () => ({
          hp,
          max: hp,
          repairAt: 0
        }))
      );
    }
    expect(state.entities.map(e => e.kind)).toEqual(['ship']);
    await sim.world.close();
  });

  test('thrusting into the outer shield rebounds without losing a life or damaging a plate', async () => {
    const impacts: ArcadeImpact[] = [];
    const sim = await createBattle({
      onImpact: impact => impacts.push(impact)
    });
    sim.frame();
    const ship = () =>
      sim.world.query({ with: ['ship', 'transform', 'velocity', 'collider'] })!;
    for (let i = 0; i < 80; i++) {
      sim.frame({ fire: false, thrust: true, turn: 0 });
      if (ship().velocity.x < 0) {
        break;
      }
    }
    expect(impacts).toHaveLength(1);
    expect(impacts[0]).toMatchObject({ kind: 'rebound', time: sim.world.time });
    expect(impacts[0]!.x).toBeCloseTo(
      CASTLE.x - RINGS[2].radius - SHIELD_WIDTH / 2,
      1
    );
    const bounced = ship();
    const x = bounced.transform.x;
    expect(bounced.ship.lives).toBe(3);
    expect(bounced.ship.invulnerable).toBe(false);
    expect(bounced.ship.score).toBe(0);
    expect(bounced.transform.rotation).toBeCloseTo(0);
    expect(bounced.velocity.y).toBeCloseTo(0);
    expect(bounced.velocity.x).toBeLessThan(0);
    expect(x).toBeLessThanOrEqual(
      CASTLE.x - RINGS[2].radius - SHIELD_WIDTH / 2 - bounced.collider.radius
    );
    expect(x).toBeGreaterThan(LAUNCH.x);
    expect(
      sim.snapshot().rings!.every(r => r.plates.every(p => p.hp === PLATE_HP))
    ).toBe(true);
    expect(sim.world.queryAll({ with: ['event'] })).toHaveLength(0);
    sim.frame({ fire: false, thrust: false, turn: 0 });
    expect(ship().transform.x).toBeLessThan(x);
    await sim.world.close();
  });

  test('glancing off an inner face preserves tangential velocity', async () => {
    const sim = await createBattle();
    sim.frame();
    const { world } = sim;
    const ring = world.query({
      where: [['ring', 'index', 2]],
      with: ['ring', 'transform']
    })!;
    ring.transform.rotation = 0;
    const ship = world.query({
      with: ['ship', 'transform', 'velocity', 'collider']
    })!;
    const limit =
      CASTLE.x + RINGS[2].radius - SHIELD_WIDTH / 2 - ship.collider.radius;
    ship.transform.x = limit - 1;
    ship.transform.y = CASTLE.y - (60 * FRAME_MS) / 1000;
    ship.velocity.x = 180;
    ship.velocity.y = 60;
    sim.frame();
    const after = world.query({ with: ['ship', 'transform', 'velocity'] })!;
    expect(after.velocity.x).toBeLessThan(0);
    expect(after.velocity.y).toBeCloseTo(60);
    expect(after.transform.x).toBeLessThanOrEqual(limit);
    expect(after.ship.lives).toBe(3);
    await world.close();
  });

  test('a rotating plate end pushes a stationary ship into the gap', async () => {
    const sim = await createBattle();
    sim.frame();
    const { world } = sim;
    const outer = RINGS[2];
    const ring = world.query({
      where: [['ring', 'index', 2]],
      with: ['ring', 'transform']
    })!;
    ring.transform.rotation = -halfArc(outer) - (spins[2]! * FRAME_MS) / 1000;
    const gap = world.query({
      where: [
        ['shieldPlate', 'ring', ring.id],
        ['shieldPlate', 'index', 1]
      ],
      with: ['shieldPlate', 'health']
    })!;
    gap.health.current = 0;
    const ship = world.query({ with: ['ship', 'transform', 'collider'] })!;
    ship.transform.x = CASTLE.x + outer.radius;
    ship.transform.y = CASTLE.y + ship.collider.radius - 0.5;
    sim.frame();
    const after = world.query({ with: ['ship', 'transform', 'velocity'] })!;
    expect(after.transform.y).toBeGreaterThanOrEqual(
      CASTLE.y + ship.collider.radius
    );
    expect(after.velocity.y).toBeGreaterThan(outer.radius * spins[2]!);
    expect(after.velocity.x).toBeCloseTo(0);
    expect(after.ship.lives).toBe(3);
    await world.close();
  });

  test('colliding with the core still costs a life', async () => {
    const sim = await createBattle();
    sim.frame();
    const ship = sim.world.query({ with: ['ship', 'transform'] })!;
    ship.transform.x = CASTLE.x;
    ship.transform.y = CASTLE.y;
    sim.frame();
    const state = sim.snapshot();
    expect(state.lives).toBe(2);
    expect(state.entities).toHaveLength(0);
    expect(state.wreck).toMatchObject({ ...CASTLE, time: state.time });
    const pending = sim.world.query({
      where: [['event', 'type', 'ship:respawn']],
      with: ['event']
    })!;
    expect(pending.event.at - state.time).toBeCloseTo(RESPAWN_MS);
    await sim.world.close();
  });

  test('the last life leaves a drifting wreck and never schedules a respawn', async () => {
    const impacts: ArcadeImpact[] = [];
    const sim = await createBattle({
      onImpact: impact => impacts.push(impact)
    });
    const ship = sim.world.query({ with: ['ship', 'transform', 'velocity'] })!;
    ship.ship.lives = 1;
    ship.transform.x = CASTLE.x;
    ship.transform.y = CASTLE.y;
    ship.transform.rotation = 0.7;
    ship.velocity.x = 60;
    sim.frame();
    const hit = sim.snapshot();
    expect(hit.lives).toBe(0);
    expect(hit.wreck).toMatchObject({
      rotation: 0.7,
      x: CASTLE.x + 1,
      y: CASTLE.y
    });
    expect(impacts.map(i => i.kind)).toEqual(['ship']);
    sim.frame();
    expect(sim.snapshot().wreck!.x).toBeCloseTo(CASTLE.x + 2);
    for (let i = 0; i < 120; i++) {
      sim.frame({ fire: true, thrust: true, turn: 1 });
    }
    expect(sim.snapshot().entities).toEqual([]);
    expect(sim.world.query({ with: ['event'] })).toBeNull();
    await sim.world.close();
  });
});
