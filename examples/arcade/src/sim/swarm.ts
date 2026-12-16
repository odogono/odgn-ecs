import type { FrameSystem } from '@odgn/ecs/loop';

import {
  displacement,
  distanceTo,
  wrap,
  type Arena,
  type Position
} from './arena';
import type { ArcadeWorld } from './components';
import type { SimOptions } from './sim';

const GOLDEN_ANGLE = Math.PI * (3 - Math.sqrt(5));
const LAUNCH_MS = 850;
const RELOAD_MS = 9000;

export const drones = (world: ArcadeWorld) =>
  world.queryAll({
    with: ['drone', 'transform', 'velocity', 'collider']
  });

type Drone = ReturnType<typeof drones>[number];

// A single shock front catches tightly packed neighbours. The others
// break formation before steering back into the chase.
export const burst = (
  world: ArcadeWorld,
  flock: Drone[],
  hit: Drone,
  arena: Arena,
  onImpact: SimOptions['onImpact']
) => {
  const origin = { x: hit.transform.x, y: hit.transform.y };
  const hive = hit.drone.castle;
  // Compact in place so subsequent shots see only survivors in the original order.
  let kept = 0;
  for (const d of flock) {
    if (d.drone.castle !== hive) {
      flock[kept++] = d;
      continue;
    }
    const { x, y } = displacement(origin, d.transform, arena);
    const distance = Math.hypot(x, y);
    if (distance < 42) {
      onImpact?.({
        kind: 'drone',
        time: world.time,
        x: d.transform.x,
        y: d.transform.y
      });
      world.delete(d);
      continue;
    }
    if (distance < 145) {
      d.drone.scatterUntil = world.time + 480;
      d.velocity.x = (230 * x) / distance;
      d.velocity.y = (230 * y) / distance;
      d.transform.rotation = Math.atan2(y, x);
    }
    flock[kept++] = d;
  }
  const kills = flock.length - kept;
  flock.length = kept;
  return kills;
};

export const createSwarm = (
  arena: Arena,
  onCue: SimOptions['onCue'],
  size = 20
): FrameSystem<ArcadeWorld> => ({
  name: 'swarm',
  run(world, dtMs) {
    const hives = world.queryAll({ with: ['swarm', 'transform'] });
    if (!hives.length) {
      return;
    }
    const player = world.query({ with: ['ship', 'transform'] })!;
    const active = drones(world);
    const now = world.time;
    const dt = dtMs / 1000;
    for (const core of hives) {
      const { swarm, transform } = core;
      const members = active.filter(d => d.drone.castle === core.id);
      if (player.ship.lives <= 0) {
        for (const d of members) {
          world.delete(d);
        }
        continue;
      }
      const chasing = !player.ship.destroyedAt && !player.ship.invulnerable;
      if (
        now >= swarm.nextAt &&
        members.length < size &&
        chasing &&
        distanceTo(transform, player.transform, arena) <= arena.range
      ) {
        if (!members.length) {
          swarm.x = transform.x;
          swarm.y = transform.y;
        }
        const occupied = new Set(members.map(d => d.drone.slot));
        const aim = displacement(transform, player.transform, arena);
        const heading = Math.atan2(aim.y, aim.x);
        for (let slot = 0; slot < size; slot++) {
          if (occupied.has(slot)) {
            continue;
          }
          const rotation = heading + 0.85 * Math.sin(slot * GOLDEN_ANGLE);
          const speed = 220 + 55 * Math.cos(slot * GOLDEN_ANGLE);
          world.create({
            collider: { radius: 8 },
            drone: { castle: core.id, launchAt: now, slot },
            transform: { rotation, x: transform.x, y: transform.y },
            velocity: {
              spin: 0,
              x: speed * Math.cos(rotation),
              y: speed * Math.sin(rotation)
            }
          });
        }
        swarm.nextAt = now + RELOAD_MS;
        onCue?.({ kind: 'swarm', time: now, x: transform.x });
      }
      if (!members.length) {
        continue;
      }
      // Steer one flock centre, then give each drone a rotating station.
      // No all-pairs neighbour search, even in the large benchmark swarm.
      const delta = displacement(
        swarm,
        chasing ? player.transform : transform,
        arena
      );
      const step = Math.min(
        1,
        (dt * 155) / Math.max(1, Math.hypot(delta.x, delta.y))
      );
      swarm.x = wrap(swarm.x + delta.x * step, arena.width);
      swarm.y = wrap(swarm.y + delta.y * step, arena.height);
      for (const { drone, transform: t, velocity: v } of members) {
        const age = now - drone.launchAt;
        if (age < LAUNCH_MS || now < drone.scatterUntil) {
          continue;
        }
        const phase = drone.slot * GOLDEN_ANGLE + now * 0.001_45;
        // Pulse inward in waves, opening a window for a multi-kill.
        const radius =
          (chasing ? 68 + 46 * Math.sin(now * 0.003 + (drone.slot % 3)) : 155) *
          Math.sqrt((drone.slot + 0.5) / size);
        const goal: Position = {
          x: wrap(swarm.x + radius * Math.cos(phase), arena.width),
          y: wrap(swarm.y + radius * Math.sin(phase), arena.height)
        };
        const { x, y } = displacement(t, goal, arena);
        const gain = Math.min(5, 255 / Math.max(1, Math.hypot(x, y)));
        v.x += (x * gain - v.x) * dt * 6;
        v.y += (y * gain - v.y) * dt * 6;
        t.rotation = Math.atan2(v.y, v.x);
      }
    }
  }
});
