import { runEvents, scheduleEvent } from '@odgn/ecs/events';
import type { FrameSystem } from '@odgn/ecs/loop';

import {
  HEIGHT,
  WIDTH,
  displacement,
  wrappedDelta,
  type Arena,
  type Position
} from './arena';
import type { ArcadeWorld, CastleRole, Supply } from './components';
import type { Rng } from './rng';
import type { SimOptions } from './sim';
import { wavePlan } from './waves';

// Seconds until the explosion front reaches a given radius.
export const impactTime = (radius: number) => -Math.log(1 - radius / 500) / 2.4;

export const CORE_RADIUS = 72;
export const CORE_SHIELD_MS = 1000;
export const coreRadius = (role: CastleRole) =>
  role === 'fortress' ? 90 : role === 'satellite' ? 54 : CORE_RADIUS;
export const SHIELD_WIDTH = 12;
// A typical breach only stays aligned for a few Frames.
export const CHARGE_MS = 80;
const BOLT_LAUNCH_SPEED = 900;
const BOLT_CRUISE_SPEED = 150;
export const BOLT_RADIUS = 5;
export const CASTLE = { x: WIDTH / 2, y: HEIGHT / 2 };
// Keep fixed defences and their patrols clear of the world seams.
export const OUTPOST = { x: 2250, y: 1540 };
export const launchPoint = (origin: Position) => ({
  x: origin.x - 350,
  y: origin.y
});
export const LAUNCH = launchPoint(CASTLE);
export const LAUNCH_SPEED = 100;
export const TAU = 2 * Math.PI;

// Shared geometry, from the innermost ring out.
export const RINGS = [
  { radius: 122, segments: 10 },
  { radius: 184, segments: 14 },
  { radius: 246, segments: 18 }
] as const;

export const ringCount = (role: CastleRole) =>
  role === 'satellite' ? 2 : RINGS.length;
export const outerRadius = (role: CastleRole) =>
  RINGS[ringCount(role) - 1]!.radius;

export const KEEP_MS = 600;
export const PLATE_STEP_MS = 30;
export const PLATE_MS = 140;
export const FLIGHT_MS = 1350;
const plateCount = RINGS.reduce((total, ring) => total + ring.segments, 0);
export const INTRO_MS =
  KEEP_MS + (plateCount - 1) * PLATE_STEP_MS + PLATE_MS + FLIGHT_MS;

type Ring = (typeof RINGS)[number];

/** A plain snapshot for the renderer, built from entities after the Frame. */
export type RingState = {
  angle: number;
  plates: { hp: number; max: number; repairAt: number }[];
  spin: number;
};

export const spawnCastle = (
  world: ArcadeWorld,
  rng: Rng,
  wave: number,
  origin = CASTLE,
  role: CastleRole = 'standard'
) => {
  const plan = wavePlan(wave);
  const satellite = role === 'satellite';
  const fortress = role === 'fortress';
  const launchAt = world.time + INTRO_MS;
  const core = world.create({
    castle: {
      charging: false,
      fireAt: launchAt + 1000,
      fireInterval: plan.fireMs,
      launchAt,
      points: fortress ? plan.points * 2 : plan.points,
      role,
      variant: wave
    },
    collider: { radius: coreRadius(role) },
    health: { current: 1, max: 1 },
    ...(plan.name === 'Hive' &&
      !satellite && {
        swarm: { nextAt: launchAt + 550, x: origin.x, y: origin.y }
      }),
    mineSpawner: {
      interval: fortress ? 1350 : plan.mineMs,
      limit: satellite ? 1 : plan.mines,
      nextAt: launchAt + 650,
      side: 1
    },
    transform: { ...origin, rotation: 0 }
  });
  RINGS.slice(0, ringCount(role)).forEach(({ segments }, index) => {
    const hp = satellite ? 2 : plan.armour[index]!;
    const ring = world.create({
      ring: { castle: core.id, index },
      transform: { ...origin, rotation: rng() * TAU },
      velocity: { spin: plan.spin[index]!, x: 0, y: 0 }
    });
    for (let i = 0; i < segments; i++) {
      world.create({
        health: { current: hp, max: hp },
        regeneration: { interval: fortress ? 750 : plan.repairMs, nextAt: 0 },
        shieldPlate: { index: i, ring: ring.id }
      });
    }
  });
  return {
    addArmour() {
      core.health.max++;
      core.health.current++;
    },
    id: core.id,
    launchAt,
    sentries: satellite ? 0 : plan.sentries,
    transform: origin
  };
};

const ringsOf = (world: ArcadeWorld, castle: number) =>
  world.queryAll({
    orderBy: [['ring', 'index']],
    where: [['ring', 'castle', castle]],
    with: ['ring', 'transform', 'velocity']
  });

const platesOf = (world: ArcadeWorld, ring: number) =>
  world.queryAll({
    orderBy: [['shieldPlate', 'index']],
    where: [['shieldPlate', 'ring', ring]],
    with: ['shieldPlate', 'health', 'regeneration']
  });

type ShieldRing = ReturnType<typeof ringsOf>[number];
type Plate = ReturnType<typeof platesOf>[number];

export const snapshotRings = (
  world: ArcadeWorld,
  castleId: number
): RingState[] =>
  ringsOf(world, castleId).map(ring => ({
    angle: ring.transform.rotation,
    plates: platesOf(world, ring.id).map(({ health, regeneration }) => ({
      hp: health.current,
      max: health.max,
      repairAt: regeneration.nextAt
    })),
    spin: ring.velocity.spin
  }));

// Narrow seams separate adjacent plates. Shots fit through broken plates.
export const halfArc = (ring: Ring) =>
  Math.PI / ring.segments - 1.8 / ring.radius;

export type Contact = { depth: number; nx: number; ny: number };

// Cross short-lived gaps quickly, then give the player room to dodge.
// A wrapped bolt keeps cruising even if it comes back through the rings.
export const slowBolt = (
  position: Position,
  velocity: Position,
  origin: Position,
  role: CastleRole
) => {
  const distance = Math.hypot(position.x - origin.x, position.y - origin.y);
  const speed = Math.hypot(velocity.x, velocity.y);
  if (distance >= outerRadius(role) && Math.round(speed) > BOLT_CRUISE_SPEED) {
    velocity.x *= BOLT_CRUISE_SPEED / speed;
    velocity.y *= BOLT_CRUISE_SPEED / speed;
  }
};

const localAngle = (ring: ShieldRing, angle: number) =>
  (((angle - ring.transform.rotation) % TAU) + TAU) % TAU;

/** A broken slot has no plate to carry a mine. A stationary plate has spin 0. */
export const plateSpinAt = (
  world: ArcadeWorld,
  castleId: number,
  level: number,
  angle: number
) => {
  const ring = world.query({
    where: [
      ['ring', 'castle', castleId],
      ['ring', 'index', level]
    ],
    with: ['ring', 'transform', 'velocity']
  })!;
  const { segments } = RINGS[level]!;
  const index =
    Math.round((localAngle(ring, angle) * segments) / TAU) % segments;
  const plate = world.query({
    where: [
      ['shieldPlate', 'ring', ring.id],
      ['shieldPlate', 'index', index]
    ],
    with: ['shieldPlate', 'health']
  });
  return plate && plate.health.current > 0 ? ring.velocity.spin : undefined;
};

const ringContact = (
  ring: ShieldRing,
  position: Position,
  radius: number,
  previous?: Position
) => {
  const shape = RINGS[ring.ring.index]!;
  const dx = position.x - ring.transform.x;
  const dy = position.y - ring.transform.y;
  const distance = Math.hypot(dx, dy);
  const radial = distance - shape.radius;
  const halfWidth = SHIELD_WIDTH / 2;
  if (Math.abs(radial) > halfWidth + radius) {
    return;
  }
  const theta = Math.atan2(dy, dx);
  const angle = localAngle(ring, theta);
  const half = halfArc(shape);
  // Fast shots can cross the midline in one Frame. Project them back
  // onto the face they entered, even when the opposite face is nearer.
  const entry = previous
    ? Math.hypot(previous.x - ring.transform.x, previous.y - ring.transform.y) -
      shape.radius
    : radial;
  const side = entry < 0 ? -1 : 1;
  const face = {
    depth: halfWidth + radius - side * radial,
    nx: (side * dx) / distance,
    ny: (side * dy) / distance
  };
  const at = (segment: number): Contact | undefined => {
    const delta = wrappedDelta((segment * TAU) / shape.segments, angle, TAU);
    if (Math.abs(delta) <= half) {
      return face;
    }

    // Outside the arc, the closest point lies on the radial end or a corner.
    const offset = delta - Math.sign(delta) * half;
    const along = Math.max(
      shape.radius - halfWidth,
      Math.min(shape.radius + halfWidth, distance * Math.cos(offset))
    );
    const x = dx - along * Math.cos(theta - offset);
    const y = dy - along * Math.sin(theta - offset);
    const separation = Math.hypot(x, y);
    if (separation <= radius && separation > 0) {
      return {
        depth: radius - separation,
        nx: x / separation,
        ny: y / separation
      };
    }
  };
  return { at, face };
};

/** Reflect only the incoming velocity normal to the rotating plate. */
export const rebound = (
  position: Position,
  velocity: Position,
  ring: ShieldRing,
  { depth, nx, ny }: Contact
) => {
  const { spin } = ring.velocity;
  const relativeX =
    velocity.x - ring.velocity.x + spin * (position.y - ring.transform.y);
  const relativeY =
    velocity.y - ring.velocity.y - spin * (position.x - ring.transform.x);
  const approach = relativeX * nx + relativeY * ny;
  if (approach < 0) {
    velocity.x -= 2 * approach * nx;
    velocity.y -= 2 * approach * ny;
  }
  // Clear the overlap even if the ship is already moving away.
  position.x += (depth + 0.01) * nx;
  position.y += (depth + 0.01) * ny;
};

const blocksFire = (
  world: ArcadeWorld,
  ring: ShieldRing,
  aim: number,
  distance: number
) => {
  const shape = RINGS[ring.ring.index]!;
  const inner = shape.radius - SHIELD_WIDTH / 2;
  if (distance < inner) {
    return false;
  }
  // The bolt needs the most angular clearance at the inner rim. This
  // also rules out the narrow seams between two intact plates.
  const clearance = halfArc(shape) + Math.asin(BOLT_RADIUS / inner);
  const angle = localAngle(ring, aim);
  return platesOf(world, ring.id).some(({ health, shieldPlate }) => {
    const centre = (shieldPlate.index * TAU) / shape.segments;
    return (
      health.current > 0 &&
      Math.abs(wrappedDelta(centre, angle, TAU)) <= clearance
    );
  });
};

// Core bolts get a burst of speed through the rings. Sentry bolts start
// outside the shields and travel at cruising speed from the outset.
export const launchBolt = (
  world: ArcadeWorld,
  { rotation, x, y }: Position & { rotation: number },
  source: number,
  offset: number,
  speed = BOLT_CRUISE_SPEED,
  ttl = 4800
) => {
  const ux = Math.cos(rotation);
  const uy = Math.sin(rotation);
  world.create({
    bullet: { hostile: true, source, ttl },
    collider: { radius: BOLT_RADIUS },
    transform: { rotation, x: x + ux * offset, y: y + uy * offset },
    velocity: { spin: 0, x: ux * speed, y: uy * speed }
  });
};

// Run after repairs so a plate that regenerates on the launch Frame blocks fire.
export const createCastleFire = (
  onCue: SimOptions['onCue'],
  arena: Arena
): FrameSystem<ArcadeWorld> => ({
  name: 'castleFire',
  run: world => {
    const player = world.query({ with: ['ship', 'transform'] });
    for (const core of world.queryAll({ with: ['castle', 'transform'] })) {
      const { castle, transform } = core;
      if (world.time < castle.fireAt - CHARGE_MS) {
        continue;
      }
      if (!player || player.ship.lives <= 0 || player.ship.destroyedAt) {
        castle.charging = false;
        continue;
      }
      const { x: dx, y: dy } = displacement(transform, player.transform, arena);
      const distance = Math.hypot(dx, dy);
      const aim = castle.charging ? transform.rotation : Math.atan2(dy, dx);
      if (
        distance > arena.range ||
        ringsOf(world, core.id).some(ring =>
          blocksFire(world, ring, aim, distance)
        )
      ) {
        if (castle.charging) {
          castle.charging = false;
        }
        continue;
      }
      if (!castle.charging) {
        transform.rotation = aim;
        castle.charging = true;
        onCue?.({ kind: 'charge', time: world.time, x: transform.x });
        castle.fireAt = world.time + CHARGE_MS;
        continue;
      }
      if (world.time < castle.fireAt) {
        continue;
      }
      launchBolt(
        world,
        transform,
        core.id,
        coreRadius(castle.role),
        BOLT_LAUNCH_SPEED
      );
      onCue?.({ kind: 'bolt', time: world.time, x: transform.x });
      castle.charging = false;
      castle.fireAt = world.time + castle.fireInterval;
    }
  }
});

export const getCastle = (world: ArcadeWorld) => getCastles(world)[0];
export const getCastles = (world: ArcadeWorld) =>
  world
    .queryAll({
      with: ['castle', 'health', 'collider', 'transform', 'mineSpawner']
    })
    .map(core => {
      const rings = ringsOf(world, core.id);
      const hit = (position: Position, radius: number, previous?: Position) => {
        const distance = Math.hypot(
          position.x - core.transform.x,
          position.y - core.transform.y
        );
        if (distance < core.collider.radius + radius) {
          return { core };
        }
        for (const ring of rings) {
          const arc = ringContact(ring, position, radius, previous);
          if (!arc) {
            continue;
          }
          let first: { contact: Contact; plate: Plate } | undefined;
          for (const plate of platesOf(world, ring.id)) {
            if (plate.health.current <= 0) {
              continue;
            }
            const contact = arc.at(plate.shieldPlate.index);
            if (!contact) {
              continue;
            }
            // A ship spanning an intact seam should leave both plates together.
            if (first) {
              return { contact: arc.face, plate: first.plate, ring };
            }
            first = { contact, plate };
          }
          if (first) {
            return { ...first, ring };
          }
        }
      };

      // New Events only become queryable at flush. Keep their handles in case
      // another shot destroys the core in this same Frame.
      const newRepairs: { id: number }[] = [];
      const damagePlate = (plate: Plate) => {
        const { health, regeneration: timer } = plate;
        health.current--;
        if (!timer.interval) {
          return;
        }
        const pending = timer.nextAt > 0;
        timer.nextAt = world.time + timer.interval;
        if (!pending) {
          newRepairs.push(
            scheduleEvent(
              world,
              'shield:repair',
              { castle: core.id, plate: plate.id },
              timer.nextAt
            )
          );
        }
      };

      const cancelRepairs = () => {
        for (const event of newRepairs.splice(0)) {
          world.delete(event);
        }
        for (const event of world.queryAll({
          where: [['event', 'type', 'shield:repair']],
          with: ['event']
        })) {
          if ((event.event.payload as { castle: number }).castle === core.id) {
            world.delete(event);
          }
        }
      };

      const disableRepairs = () => {
        cancelRepairs();
        for (const ring of rings) {
          for (const { regeneration: timer } of platesOf(world, ring.id)) {
            timer.interval = 0;
            timer.nextAt = 0;
          }
        }
      };
      const cutSupply = (kind: Supply) => {
        // A cut strips one layer, but only a direct hit kills the core.
        core.health.max--;
        core.health.current = Math.max(1, core.health.current - 1);
        core.castle.shieldUntil = 0;
        if (kind === 'repair') {
          disableRepairs();
        } else {
          core.mineSpawner.limit = 0;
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
        for (const mine of world.queryAll({
          where: [['mine', 'castle', core.id]],
          with: ['mine']
        })) {
          world.delete(mine);
        }
        for (const guard of world.queryAll({
          where: [['patrol', 'castle', core.id]],
          with: ['patrol']
        })) {
          world.delete(guard);
        }
        for (const drone of world.queryAll({
          where: [['drone', 'castle', core.id]],
          with: ['drone']
        })) {
          world.delete(drone);
        }
        cancelRepairs();
        world.delete(core);
      };
      return {
        castle: core.castle,
        cutSupply,
        damagePlate,
        destroy,
        health: core.health,
        hit,
        id: core.id,
        mineSpawner: core.mineSpawner,
        transform: core.transform
      };
    });

const shipInOpening = (plate: Plate) => {
  const { shieldPlate, world } = plate;
  const ship = world.query({ with: ['ship', 'transform', 'collider'] });
  const parent = world.get(shieldPlate.ring);
  const ring =
    parent &&
    world.query({ entity: parent, with: ['ring', 'transform', 'velocity'] });
  if (!ship || ship.ship.destroyedAt || !ring) {
    return false;
  }
  const arc = ringContact(ring, ship.transform, ship.collider.radius);
  return !!arc?.at(shieldPlate.index);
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
