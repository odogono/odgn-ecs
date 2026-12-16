import { expect, test } from 'bun:test';

import {
  HEIGHT,
  WIDTH,
  forEachWrappedPosition,
  wrappedLerp
} from '../sim/arena';
import { createSim } from '../sim/sim';

test('interpolation follows the short path in either direction across an edge', () => {
  expect(wrappedLerp(2, HEIGHT - 2, 0.25, HEIGHT)).toBe(1);
  expect(wrappedLerp(2, HEIGHT - 2, 0.75, HEIGHT)).toBe(HEIGHT - 1);
  expect(wrappedLerp(WIDTH - 2, 2, 0.75, WIDTH)).toBe(1);
  expect(wrappedLerp(20, 30, 0.5, WIDTH)).toBe(25);
});

const positions = (x: number, y: number) => {
  const points: number[][] = [];
  forEachWrappedPosition(x, y, 10, (px, py) => points.push([px, py]));
  return points;
};

test('an object appears once inside, twice at an edge and four times at a corner', () => {
  expect(positions(50, 50)).toEqual([[50, 50]]);
  expect(positions(50, 2)).toEqual([
    [50, 2],
    [50, HEIGHT + 2]
  ]);
  expect(positions(2, HEIGHT - 1)).toEqual([
    [2, HEIGHT - 1],
    [WIDTH + 2, HEIGHT - 1],
    [2, -1],
    [WIDTH + 2, -1]
  ]);
});

const withAsteroid = async (x: number, y: number) => {
  const sim = await createSim({ scenario: 'asteroids' });
  sim.frame();
  const { world } = sim;
  for (const asteroid of world.queryAll({ with: ['asteroid'] })) {
    world.delete(asteroid);
  }
  world.create({
    asteroid: { size: 1 },
    collider: { radius: 12 },
    transform: { rotation: 0, x, y },
    velocity: { spin: 0, x: 0, y: 0 }
  });
  return sim;
};

test('a bullet hits once across a corner and a near miss continues', async () => {
  const sim = await withAsteroid(4, 4);
  for (const x of [WIDTH - 12, WIDTH - 3]) {
    sim.world.create({
      bullet: { ttl: 1000 },
      collider: { radius: 2 },
      transform: { rotation: 0, x, y: HEIGHT - 3 },
      velocity: { spin: 0, x: 0, y: 0 }
    });
  }
  sim.world.flush();
  sim.frame();
  const { entities, score } = sim.snapshot();
  expect(score).toBe(100);
  expect(entities.some(e => e.kind === 'asteroid')).toBe(false);
  expect(entities.filter(e => e.kind === 'bullet').map(e => e.x)).toEqual([
    WIDTH - 12
  ]);
  await sim.world.close();
});

test('the ship can hit an asteroid when only the ship crosses the edge', async () => {
  const sim = await withAsteroid(WIDTH / 2, HEIGHT - 20);
  const ship = sim.world.query({ with: ['ship', 'transform'] })!;
  ship.ship.invulnerable = false;
  ship.transform.y = 3;
  sim.world.flush();
  sim.frame();
  expect(sim.snapshot().lives).toBe(2);
  expect(sim.snapshot().entities.some(e => e.kind === 'asteroid')).toBe(false);
  await sim.world.close();
});
