import { HEIGHT, WIDTH, wrappedDelta } from './arena';
import type { Rng } from './rng';

export const CORE_RADIUS = 72;
export const SHIELD_WIDTH = 20;
export const CASTLE = { x: WIDTH / 2, y: HEIGHT / 2 };
export const LAUNCH = { x: WIDTH / 2, y: HEIGHT / 2 + 350 };
export const TAU = 2 * Math.PI;

// Angles increase clockwise on the playfield. Each segment has one bit.
export const RINGS = [
  { radius: 122, segments: 10, spin: 0.48 },
  { radius: 184, segments: 14, spin: -0.34 },
  { radius: 246, segments: 18, spin: 0.23 }
] as const;
export type RingState = { angle: number; mask: number };

export const createRings = (rng: Rng): RingState[] =>
  RINGS.map(({ segments }) => ({
    angle: rng() * TAU,
    mask: (1 << segments) - 1
  }));

// Narrow seams separate adjacent plates. Shots fit through broken plates.
export const halfArc = (ring: (typeof RINGS)[number]) =>
  Math.PI / ring.segments - 1.8 / ring.radius;

/** Circle vs annular sectors. Check the ends as well as the curved faces. */
export const castleHit = (
  rings: RingState[],
  x: number,
  y: number,
  radius: number
) => {
  const dx = x - CASTLE.x;
  const dy = y - CASTLE.y;
  const distance = Math.hypot(dx, dy);
  if (distance < CORE_RADIUS + radius) {
    return 'core';
  }
  for (const [index, ring] of RINGS.entries()) {
    if (Math.abs(distance - ring.radius) > SHIELD_WIDTH / 2 + radius) {
      continue;
    }
    const state = rings[index]!;
    const relative = Math.atan2(dy, dx) - state.angle;
    const angle = ((relative % TAU) + TAU) % TAU;
    const step = TAU / ring.segments;
    for (let i = 0; i < ring.segments; i++) {
      const bit = 1 << i;
      if (!(state.mask & bit)) {
        continue;
      }
      const delta = Math.abs(wrappedDelta(i * step, angle, TAU));
      if (delta <= halfArc(ring)) {
        return { bit, index };
      }
      // Project onto the closest radial end of this plate.
      const offset = delta - halfArc(ring);
      const along = distance * Math.cos(offset);
      const beyond = Math.max(
        0,
        Math.abs(along - ring.radius) - SHIELD_WIDTH / 2
      );
      if (Math.hypot(beyond, distance * Math.sin(offset)) <= radius) {
        return { bit, index };
      }
    }
  }
  return null;
};
