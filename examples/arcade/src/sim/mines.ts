import type { FrameSystem } from '@odgn/ecs/loop';

import { displacement, type Arena } from './arena';
import {
  RINGS,
  SHIELD_WIDTH,
  outerRadius,
  plateSpinAt,
  ringCount
} from './castle';
import type { ArcadeWorld, CastleRole } from './components';
import type { Rng } from './rng';
import type { SimOptions } from './sim';

const OUTBOUND_SPEED = 320;
const CHASE_SPEED = 140;

const activeMines = (world: ArcadeWorld) =>
  world.queryAll({
    with: ['mine', 'transform', 'velocity', 'collider']
  });

const climb = (
  world: ArcadeWorld,
  core: {
    castle: { role: CastleRole };
    id: number;
    transform: { x: number; y: number };
  },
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
  const shape =
    mine.level < ringCount(core.castle.role) ? RINGS[mine.level] : undefined;
  if (!shape) {
    if (
      distance >=
      outerRadius(core.castle.role) + SHIELD_WIDTH / 2 + collider.radius
    ) {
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
  onCue: SimOptions['onCue'],
  arena: Arena
): FrameSystem<ArcadeWorld> => ({
  name: 'mines',
  run: (world, dtMs) => {
    const cores = world.queryAll({
      with: ['castle', 'mineSpawner', 'transform']
    });
    const player = world.query({ with: ['ship', 'transform'] });
    const active = activeMines(world);
    if (!player || player.ship.lives <= 0) {
      for (const mine of active) {
        world.delete(mine);
      }
      return;
    }
    const ship = player.transform;

    const turn = 1 - Math.exp(-dtMs / 160);
    for (const enemy of active) {
      const { mine, transform, velocity } = enemy;
      const core = cores.find(c => c.id === mine.castle);
      if (!core) {
        world.delete(enemy);
        continue;
      }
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
      const { x: dx, y: dy } = displacement(transform, ship, arena);
      const distance = Math.hypot(dx, dy);
      if (distance > 0) {
        // Ease into turns so a quick dodge can send the mine past the ship.
        velocity.x += ((CHASE_SPEED * dx) / distance - velocity.x) * turn;
        velocity.y += ((CHASE_SPEED * dy) / distance - velocity.y) * turn;
      }
    }
    for (const core of cores) {
      const { mineSpawner, transform: origin } = core;
      const delta = displacement(origin, ship, arena);
      if (
        player.ship.destroyedAt ||
        Math.hypot(delta.x, delta.y) > arena.range ||
        active.filter(m => m.mine.castle === core.id).length >=
          mineSpawner.limit ||
        world.time < mineSpawner.nextAt
      ) {
        continue;
      }

      // Alternate sides so the mines approach from different directions.
      const angle =
        Math.atan2(delta.y, delta.x) + (mineSpawner.side * Math.PI) / 3;
      world.create({
        collider: { radius: 14 },
        mine: { castle: core.id, homing: false },
        transform: { rotation: angle, x: origin.x, y: origin.y },
        velocity: {
          spin: mineSpawner.side * 1.6,
          x: OUTBOUND_SPEED * Math.cos(angle),
          y: OUTBOUND_SPEED * Math.sin(angle)
        }
      });
      onCue?.({ kind: 'mineLaunch', time: world.time, x: origin.x });
      mineSpawner.side *= -1;
      mineSpawner.nextAt = world.time + mineSpawner.interval;
    }
  }
});
