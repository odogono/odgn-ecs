import { describe, expect, test } from 'bun:test';

import {
  CASTLE,
  LAUNCH,
  PLATE_HP,
  REPAIR_MS,
  RINGS,
  TAU,
  getCastle
} from '../sim/castle';
import { FRAME_MS, createSim } from '../sim/sim';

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
  sim.world.db.close();
  return snapshot;
};

describe('arcade sim', () => {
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
  test('the ship faces three full rings that spin independently', async () => {
    const sim = await createSim();
    sim.frame();
    const start = sim.snapshot();
    expect(start.entities).toHaveLength(1);
    expect(start.entities[0]).toMatchObject({
      kind: 'ship',
      rotation: -Math.PI / 2,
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
      expect(ring.velocity.spin).toBe(RINGS[i]!.spin);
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
        (ring.spin * FRAME_MS) / 1000,
        6
      );
    }
    sim.world.db.close();
  });

  test('a destroyed plate leaves a rotating opening and the ends still collide', async () => {
    const sim = await createSim();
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
    sim.world.db.close();
  });

  test('three hits break the same moving plate and only the last scores', async () => {
    const sim = await createSim();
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
      expect(sim.snapshot().entities.map(e => e.kind)).toEqual(['ship']);
      for (let i = 0; i < 30; i++) {
        sim.frame();
      }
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
    sim.world.db.close();
  });

  test('repairs wait for the ship, recharge in place and stop at full health', async () => {
    const sim = await createSim();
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
    world.query({ with: ['ship', 'transform'] })!.transform.y = LAUNCH.y;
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
    sim.world.db.close();
  });

  test('a plate hit and core hit in one Frame leave no repair Event behind', async () => {
    const sim = await createSim();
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
    sim.world.db.close();
  });

  test('shots break shields, clear the core and leave the next wave intact', async () => {
    const sim = await createSim();
    sim.frame();
    const fire = { fire: true, thrust: false, turn: 0 };
    let state = sim.snapshot();
    for (let i = 0; i < 600 && state.rings!.length; i++) {
      sim.frame(fire);
      state = sim.snapshot();
    }
    expect(state.rings).toEqual([]);
    for (const component of [
      'castle',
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
      sim.frame(fire);
      state = sim.snapshot();
    }
    expect(state.wave).toBe(2);
    expect(state.rings!.flatMap(r => r.plates)).toEqual(
      Array.from({ length: 42 }, () => ({ hp: PLATE_HP, repairAt: 0 }))
    );
    expect(state.entities.map(e => e.kind)).toEqual(['ship']);
    sim.world.db.close();
  });

  test('flying into a shield costs one life and resets the ship outside', async () => {
    const sim = await createSim();
    for (let i = 0; i < 80 && sim.snapshot().lives === 3; i++) {
      sim.frame({ fire: false, thrust: true, turn: 0 });
    }
    const state = sim.snapshot();
    expect(state.lives).toBe(2);
    expect(state.entities[0]).toMatchObject(LAUNCH);
    sim.world.db.close();
  });
});
