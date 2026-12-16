import type { FrameSystem } from '@odgn/ecs/loop';

import type { Position } from './arena';
import { RINGS, TAU, impactTime, type RingState } from './castle';
import type { ArcadeWorld } from './components';
import { createRng } from './rng';

// Keep the plate pattern until the expanding shockwave reaches this ring.
// The core and its children can be deleted immediately, without dangling references.
export const queueDebris = (
  world: ArcadeWorld,
  rings: RingState[],
  origin: Position
) => {
  const queue = (
    ring: number,
    delay: number,
    angle: number,
    spin: number,
    mask: number
  ) => {
    world.create({
      fracture: {
        angle,
        at: world.time + delay * 1000,
        mask,
        ring,
        spin,
        x: origin.x,
        y: origin.y
      }
    });
  };
  queue(-1, 0, 0, 0, 0);
  rings.forEach(({ angle, plates, spin }, index) => {
    // At most 18 segments per ring. Gaps must stay clear when the ring breaks.
    const mask = plates.reduce(
      (bits, p, j) => (p.hp ? bits | (1 << j) : bits),
      0
    );
    const delay = impactTime(RINGS[index]!.radius);
    if (mask) {
      queue(index, delay, angle + spin * delay, spin, mask);
    }
  });
};

const piece = (
  world: ArcadeWorld,
  origin: Position,
  velocity: Position,
  rotation: number,
  spin: number,
  lifetime: number,
  radius = 0
) => {
  world.create({
    ...(radius && { collider: { radius } }),
    debris: { expiresAt: world.time + lifetime },
    transform: { rotation, x: origin.x, y: origin.y },
    velocity: { spin, x: velocity.x, y: velocity.y }
  });
};

export const fragments = (world: ArcadeWorld) =>
  world.queryAll({
    where: [['debris', 'expiresAt', '>', world.time]],
    with: ['debris', 'transform', 'velocity', 'collider']
  });
export type Fragment = ReturnType<typeof fragments>[number];

export const shatter = (world: ArcadeWorld, shard: Fragment) => {
  const { transform: t, velocity: v } = shard;
  // Opposite impulses keep the centre of the spray on the old trajectory.
  for (let i = 0; i < 6; i++) {
    const angle = t.rotation + (i * TAU) / 6;
    const speed = 95 + 25 * (i % 3);
    piece(
      world,
      t,
      { x: v.x + speed * Math.cos(angle), y: v.y + speed * Math.sin(angle) },
      angle,
      i % 2 ? 9 : -9,
      450 + i * 55
    );
  }
  world.delete(shard);
};

export const clearDebris = (world: ArcadeWorld) => {
  for (const e of world.queryAll({ with: ['fracture'] })) {
    world.delete(e);
  }
  for (const e of world.queryAll({ with: ['debris'] })) {
    world.delete(e);
  }
};

export const debris: FrameSystem<ArcadeWorld> = {
  name: 'debris',
  run(world) {
    for (const e of world.queryAll({
      where: [['debris', 'expiresAt', '<=', world.time]],
      with: ['debris']
    })) {
      world.delete(e);
    }
    for (const e of world.queryAll({
      where: [['fracture', 'at', '<=', world.time]],
      with: ['fracture']
    })) {
      const { fracture: f } = e;
      const random = createRng(e.id);
      const ring = RINGS[f.ring];
      const radius = ring?.radius ?? 0;
      const count = ring?.segments ?? 8;
      for (let j = 0; j < count; j++) {
        if (ring && !(f.mask & (1 << j))) {
          continue;
        }
        for (let k = 0; k < 5; k++) {
          const heavy = k === 0 && j % (ring ? 5 : 2) === 0;
          const angle = f.angle + (TAU * (j + (random() - 0.5) * 0.85)) / count;
          const dx = Math.cos(angle),
            dy = Math.sin(angle);
          const speed = heavy ? 100 + random() * 85 : 100 + random() * 260;
          const tangent = f.spin * radius + (random() - 0.5) * 90;
          piece(
            world,
            { x: f.x + radius * dx, y: f.y + radius * dy },
            { x: speed * dx - tangent * dy, y: speed * dy + tangent * dx },
            angle,
            (random() - 0.5) * 12,
            heavy ? 3200 + random() * 1200 : 600 + random() * 680,
            heavy ? 12 + random() * 4 : 0
          );
        }
      }
      world.delete(e);
    }
  }
};
