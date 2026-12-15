import type { FrameSystem } from '@odgn/ecs/loop';

import { HEIGHT, WIDTH, wrappedDelta } from './arena';
import { RINGS, SHIELD_WIDTH, plateSpinAt } from './castle';
import type { ArcadeWorld } from './components';
import type { Rng } from './rng';
import type { SimOptions } from './sim';

const MAX_MINES = 3;
const INTERVAL_MS = 2500;
const OUTBOUND_SPEED = 320;
const CHASE_SPEED = 140;
const OUTER_EDGE = RINGS.at(-1)!.radius + SHIELD_WIDTH / 2;

const activeMines = (world: ArcadeWorld) =>
  world.queryAll({
    with: ['mine', 'transform', 'velocity', 'collider']
  });

const climb = (
  world: ArcadeWorld,
  core: { id: number; transform: { x: number; y: number } },
  {
    collider,
    mine,
    transform,
    velocity
  }: ReturnType<typeof activeMines>[number],
  dt: number,
  random: Rng
) => {
  const x = transform.x - core.transform.x;
  const y = transform.y - core.transform.y;
  const distance = Math.hypot(x, y);
  const shape = RINGS[mine.level];
  if (!shape) {
    if (distance >= OUTER_EDGE + collider.radius) {
      // Keep chasing even if the ship leads the mine back inside.
      mine.homing = true;
      velocity.spin *= 2;
    }
    return;
  }

  // Shorten the last step so the mine stops against the inner face.
  const radius = shape.radius - SHIELD_WIDTH / 2 - collider.radius;
  const remaining = radius - distance;
  if (remaining > OUTBOUND_SPEED * dt) {
    return;
  }
  const angle = Math.atan2(y, x);
  if (remaining > 0.001) {
    velocity.x = (remaining * Math.cos(angle)) / dt;
    velocity.y = (remaining * Math.sin(angle)) / dt;
    return;
  }

  const spin = plateSpinAt(world, core.id, mine.level, angle);
  if (spin !== undefined) {
    if (!mine.leaveAt) {
      mine.leaveAt = world.time + 450 + random() * 700;
    }
    if (world.time < mine.leaveAt) {
      // Move to the same point on the rotating plate next Frame.
      const next = angle + spin * dt;
      velocity.x = (radius * Math.cos(next) - x) / dt;
      velocity.y = (radius * Math.sin(next) - y) / dt;
      return;
    }
  }

  // A gap skips the ride. Breaking a plate releases its rider early.
  mine.level++;
  mine.leaveAt = 0;
  velocity.x = OUTBOUND_SPEED * Math.cos(angle);
  velocity.y = OUTBOUND_SPEED * Math.sin(angle);
};

// Run after siege. The usual movement System handles both phases and wrapping.
export const createMines = (
  random: Rng,
  onCue: SimOptions['onCue']
): FrameSystem<ArcadeWorld> => ({
  name: 'mines',
  run: (world, dtMs) => {
    const core = world.query({ with: ['mineSpawner', 'transform'] });
    const player = world.query({ with: ['ship', 'transform'] });
    const active = activeMines(world);
    if (!core || !player || player.ship.lives <= 0) {
      for (const mine of active) {
        world.delete(mine);
      }
      return;
    }
    const ship = player.transform;
    const { mineSpawner, transform: origin } = core;
    const turn = 1 - Math.exp(-dtMs / 160);
    for (const enemy of active) {
      const { mine, transform, velocity } = enemy;
      if (!mine.homing) {
        climb(world, core, enemy, dtMs / 1000, random);
        if (!mine.homing) {
          continue;
        }
        onCue?.({ kind: 'homing', time: world.time, x: transform.x });
      }
      // Climbing continues, but a homing mine coasts until there is a target.
      if (player.ship.destroyedAt) {
        continue;
      }
      const dx = wrappedDelta(transform.x, ship.x, WIDTH);
      const dy = wrappedDelta(transform.y, ship.y, HEIGHT);
      const distance = Math.hypot(dx, dy);
      if (distance > 0) {
        // Ease into turns so a quick dodge can send the mine past the ship.
        velocity.x += ((CHASE_SPEED * dx) / distance - velocity.x) * turn;
        velocity.y += ((CHASE_SPEED * dy) / distance - velocity.y) * turn;
      }
    }
    if (
      player.ship.destroyedAt ||
      active.length >= MAX_MINES ||
      world.time < mineSpawner.nextAt
    ) {
      return;
    }

    // Alternate sides so the mines approach from different directions.
    const angle =
      Math.atan2(ship.y - origin.y, ship.x - origin.x) +
      (mineSpawner.side * Math.PI) / 3;
    world.create({
      collider: { radius: 14 },
      mine: { homing: false },
      transform: { rotation: angle, x: origin.x, y: origin.y },
      velocity: {
        spin: mineSpawner.side * 1.6,
        x: OUTBOUND_SPEED * Math.cos(angle),
        y: OUTBOUND_SPEED * Math.sin(angle)
      }
    });
    onCue?.({ kind: 'mineLaunch', time: world.time, x: origin.x });
    mineSpawner.side *= -1;
    mineSpawner.nextAt = world.time + INTERVAL_MS;
  }
});
