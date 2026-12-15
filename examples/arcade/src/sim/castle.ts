import { runEvents, scheduleEvent } from '@odgn/ecs/events';
import type { FrameSystem } from '@odgn/ecs/loop';

import { HEIGHT, WIDTH, wrappedDelta } from './arena';
import type { ArcadeWorld } from './components';
import type { Rng } from './rng';

export const CORE_RADIUS = 72;
export const SHIELD_WIDTH = 20;
export const PLATE_HP = 3;
export const REPAIR_MS = 4000;
export const CASTLE = { x: WIDTH / 2, y: HEIGHT / 2 };
export const LAUNCH = { x: WIDTH / 2, y: HEIGHT / 2 + 350 };
export const TAU = 2 * Math.PI;

// Angles increase clockwise on the playfield.
export const RINGS = [
  { radius: 122, segments: 10, spin: 0.48 },
  { radius: 184, segments: 14, spin: -0.34 },
  { radius: 246, segments: 18, spin: 0.23 }
] as const;

type Ring = (typeof RINGS)[number];

/** A plain snapshot for the renderer, built from entities after the Frame. */
export type RingState = {
  angle: number;
  plates: { hp: number; repairAt: number }[];
};

export const spawnCastle = (world: ArcadeWorld, rng: Rng) => {
  const core = world.create({
    castle: { points: 500 },
    collider: { radius: CORE_RADIUS },
    health: { current: 1, max: 1 },
    transform: { ...CASTLE, rotation: 0 }
  });
  RINGS.forEach(({ segments, spin }, index) => {
    const ring = world.create({
      ring: { castle: core.id, index },
      transform: { ...CASTLE, rotation: rng() * TAU },
      velocity: { spin, x: 0, y: 0 }
    });
    for (let i = 0; i < segments; i++) {
      world.create({
        health: { current: PLATE_HP, max: PLATE_HP },
        regeneration: { interval: REPAIR_MS, nextAt: 0 },
        shieldPlate: { index: i, ring: ring.id }
      });
    }
  });
};

const ringsOf = (world: ArcadeWorld, castle: number) =>
  world.queryAll({
    orderBy: [['ring', 'index']],
    where: [['ring', 'castle', castle]],
    with: ['ring', 'transform']
  });

const platesOf = (world: ArcadeWorld, ring: number) =>
  world.queryAll({
    orderBy: [['shieldPlate', 'index']],
    where: [['shieldPlate', 'ring', ring]],
    with: ['shieldPlate', 'health', 'regeneration']
  });

type ShieldRing = ReturnType<typeof ringsOf>[number];
type Plate = ReturnType<typeof platesOf>[number];

export const snapshotRings = (world: ArcadeWorld): RingState[] => {
  const core = world.query({ with: ['castle'] });
  if (!core) {
    return [];
  }
  return ringsOf(world, core.id).map(ring => ({
    angle: ring.transform.rotation,
    plates: platesOf(world, ring.id).map(({ health, regeneration }) => ({
      hp: health.current,
      repairAt: regeneration.nextAt
    }))
  }));
};

// Narrow seams separate adjacent plates. Shots fit through broken plates.
export const halfArc = (ring: Ring) =>
  Math.PI / ring.segments - 1.8 / ring.radius;

/** Circle vs annular sector, including both radial ends. */
const touchesPlate = (
  ring: Ring,
  segment: number,
  angle: number,
  distance: number,
  radius: number
) => {
  const delta = Math.abs(
    wrappedDelta((segment * TAU) / ring.segments, angle, TAU)
  );
  const offset = Math.max(0, delta - halfArc(ring));
  const along = distance * Math.cos(offset);
  const beyond = Math.max(0, Math.abs(along - ring.radius) - SHIELD_WIDTH / 2);
  return Math.hypot(beyond, distance * Math.sin(offset)) <= radius;
};

type Position = { x: number; y: number };

const ringContact = (ring: ShieldRing, position: Position, radius: number) => {
  const shape = RINGS[ring.ring.index]!;
  const dx = position.x - ring.transform.x;
  const dy = position.y - ring.transform.y;
  const distance = Math.hypot(dx, dy);
  if (Math.abs(distance - shape.radius) > SHIELD_WIDTH / 2 + radius) {
    return;
  }
  const relative = Math.atan2(dy, dx) - ring.transform.rotation;
  const angle = ((relative % TAU) + TAU) % TAU;
  return (segment: number) =>
    touchesPlate(shape, segment, angle, distance, radius);
};

export const getCastle = (world: ArcadeWorld) => {
  const core = world.query({
    with: ['castle', 'health', 'collider', 'transform']
  });
  if (!core) {
    return;
  }
  const rings = ringsOf(world, core.id);
  const hit = (position: Position, radius: number) => {
    const distance = Math.hypot(
      position.x - core.transform.x,
      position.y - core.transform.y
    );
    if (distance < core.collider.radius + radius) {
      return { core };
    }
    for (const ring of rings) {
      const touches = ringContact(ring, position, radius);
      if (!touches) {
        continue;
      }
      const plate = platesOf(world, ring.id).find(
        p => p.health.current > 0 && touches(p.shieldPlate.index)
      );
      if (plate) {
        return { plate };
      }
    }
  };

  // New Events only become queryable at flush. Keep their handles in case
  // another shot destroys the core in this same Frame.
  const newRepairs: { id: number }[] = [];
  const damagePlate = (plate: Plate) => {
    const { health, regeneration: timer } = plate;
    health.current--;
    const pending = timer.nextAt > 0;
    timer.nextAt = world.time + timer.interval;
    if (!pending) {
      newRepairs.push(
        scheduleEvent(world, 'shield:repair', { plate: plate.id }, timer.nextAt)
      );
    }
  };

  const destroy = () => {
    // Remove children first, including any that moved or took damage this Frame.
    for (const ring of rings) {
      for (const plate of platesOf(world, ring.id)) {
        world.delete(plate);
      }
      world.delete(ring);
    }
    world.delete(core);
    for (const event of newRepairs) {
      world.delete(event);
    }
    for (const event of world.queryAll({
      where: [['event', 'type', 'shield:repair']],
      with: ['event']
    })) {
      world.delete(event);
    }
  };
  return { damagePlate, destroy, hit };
};

const shipInOpening = (plate: Plate) => {
  const { shieldPlate, world } = plate;
  const ship = world.query({ with: ['ship', 'transform', 'collider'] });
  const parent = world.get(shieldPlate.ring);
  const ring =
    parent && world.query({ entity: parent, with: ['ring', 'transform'] });
  if (!ship || !ring) {
    return false;
  }
  const touches = ringContact(ring, ship.transform, ship.collider.radius);
  return touches?.(shieldPlate.index);
};

// Keep one repair Event per damaged plate. A later hit pushes its deadline
// back, and a ship in the opening keeps a broken plate from closing.
export const regeneration: FrameSystem<ArcadeWorld> = {
  name: 'regeneration',
  run: world =>
    runEvents(
      world,
      'shield:repair',
      ({ event, payload }) => {
        const { plate: id } = payload as { plate: number };
        const entity = world.get(id);
        const plate =
          entity &&
          world.query({
            entity,
            with: ['health', 'regeneration', 'shieldPlate']
          });
        if (!plate) {
          return;
        }
        const { health, regeneration: timer } = plate;
        if (timer.nextAt > world.time) {
          event.event.at = timer.nextAt;
          return false;
        }
        if (health.current === 0 && shipInOpening(plate)) {
          return false;
        }
        health.current++;
        if (health.current === health.max) {
          timer.nextAt = 0;
          return;
        }
        timer.nextAt = world.time + timer.interval;
        event.event.at = timer.nextAt;
        return false;
      },
      { flush: false }
    )
};
