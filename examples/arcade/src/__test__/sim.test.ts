import { describe, expect, test } from 'bun:test';

import { CASTLE, LAUNCH, RINGS, TAU, castleHit } from '../sim/castle';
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
    sim.frame();
    const next = sim.snapshot();
    for (const [i, ring] of RINGS.entries()) {
      expect(start.rings![i]!.mask).toBe((1 << ring.segments) - 1);
      expect(next.rings![i]!.angle - start.rings![i]!.angle).toBeCloseTo(
        (ring.spin * FRAME_MS) / 1000,
        6
      );
    }
    sim.world.db.close();
  });

  test('a destroyed plate leaves a rotating opening and the ends still collide', () => {
    const rings = RINGS.map(() => ({ angle: 0, mask: 0 }));
    const inner = rings[0]!;
    const { radius, segments } = RINGS[0];
    const hit = (angle: number, size: number) =>
      castleHit(
        rings,
        CASTLE.x + radius * Math.cos(angle),
        CASTLE.y + radius * Math.sin(angle),
        size
      );
    inner.mask = 1;
    expect(hit(0, 2)).toEqual({ bit: 1, index: 0 });
    expect(hit(TAU - Math.PI / segments - 0.05, 14)).toEqual({
      bit: 1,
      index: 0
    });
    inner.angle = Math.PI / 2;
    expect(hit(0, 2)).toBeNull();
    expect(hit(Math.PI / 2, 2)).toEqual({ bit: 1, index: 0 });
    inner.mask = 0;
    expect(hit(Math.PI / 2, 2)).toBeNull();
  });

  test('shots break shields, clear the core and leave the next wave intact', async () => {
    const sim = await createSim();
    sim.frame();
    const fire = { fire: true, thrust: false, turn: 0 };
    let state = sim.snapshot();
    for (let i = 0; i < 120 && state.rings!.length; i++) {
      sim.frame(fire);
      state = sim.snapshot();
      if (state.score === 10) {
        expect(state.rings![2]!.mask).not.toBe((1 << RINGS[2].segments) - 1);
      }
    }
    expect(state.rings).toEqual([]);
    expect(state.score).toBeGreaterThanOrEqual(530);
    expect(state.entities.map(e => e.kind)).toEqual(['ship']);
    for (let i = 0; i < 100 && state.wave === 1; i++) {
      sim.frame(fire);
      state = sim.snapshot();
    }
    expect(state.wave).toBe(2);
    expect(state.rings!.map(r => r.mask)).toEqual(
      RINGS.map(r => (1 << r.segments) - 1)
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
