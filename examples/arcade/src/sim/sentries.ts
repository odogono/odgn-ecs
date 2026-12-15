import type { FrameSystem } from '@odgn/ecs/loop';

import { HEIGHT, WIDTH, wrappedDelta } from './arena';
import {
  BOLT_RADIUS,
  CASTLE,
  RINGS,
  SHIELD_WIDTH,
  TAU,
  launchBolt
} from './castle';
import type { ArcadeWorld } from './components';
import type { SimOptions } from './sim';

export const LOCK_MS = 550;
const ORBIT = 300;
const CLEARANCE = RINGS.at(-1)!.radius + SHIELD_WIDTH / 2 + BOLT_RADIUS;

export const spawnSentries = (
  world: ArcadeWorld,
  count: number,
  startsAt: number
) => {
  for (let i = 0; i < count; i++) {
    const angle = -2.45 + (i * TAU) / count;
    world.create({
      collider: { radius: 17 },
      health: { current: 2, max: 2 },
      patrol: { angle, radius: ORBIT, spin: 0.56, startsAt },
      targeting: {
        fireAt: startsAt + 1800 + i * 1500,
        interval: 3200,
        locked: false
      },
      transform: {
        rotation: angle + Math.PI / 2,
        x: CASTLE.x + ORBIT * Math.cos(angle),
        y: CASTLE.y + ORBIT * Math.sin(angle)
      }
    });
  }
};

export const sentries = (world: ArcadeWorld) =>
  world.queryAll({
    with: ['patrol', 'targeting', 'collider', 'health', 'transform']
  });

// Finish movement before testing collisions. Hold still during a lock so
// the line shown to the player is exactly the path the bolt will take.
export const patrol: FrameSystem<ArcadeWorld> = {
  name: 'patrol',
  run: (world, dtMs) => {
    for (const { patrol: orbit, targeting, transform } of sentries(world)) {
      if (world.time < orbit.startsAt || targeting.locked) {
        continue;
      }
      orbit.angle += (orbit.spin * dtMs) / 1000;
      transform.x = CASTLE.x + orbit.radius * Math.cos(orbit.angle);
      transform.y = CASTLE.y + orbit.radius * Math.sin(orbit.angle);
      transform.rotation = orbit.angle + Math.PI / 2;
    }
  }
};

// Resolve fire after siege, so destroying a sentry on its firing Frame
// cancels the shot. No extra spawner is needed until the next wave.
export const createSentryFire = (
  onCue: SimOptions['onCue']
): FrameSystem<ArcadeWorld> => ({
  name: 'sentryFire',
  run: world => {
    const guards = sentries(world);
    if (!guards.length) {
      return;
    }
    const player = world.query({ with: ['ship', 'transform'] });
    if (
      !player ||
      player.ship.lives <= 0 ||
      !world.query({ with: ['castle'] })
    ) {
      for (const guard of guards) {
        world.delete(guard);
      }
      return;
    }
    for (const { patrol: orbit, targeting, transform } of guards) {
      if (world.time < targeting.fireAt - LOCK_MS) {
        continue;
      }
      if (player.ship.destroyedAt || player.ship.invulnerable) {
        targeting.locked = false;
        continue;
      }
      const { x, y } = transform;
      if (targeting.locked) {
        if (world.time >= targeting.fireAt) {
          launchBolt(world, transform, 20);
          onCue?.({ kind: 'bolt', time: world.time, x });
          targeting.locked = false;
          targeting.fireAt = world.time + targeting.interval;
        }
        continue;
      }
      const dx = wrappedDelta(x, player.transform.x, WIDTH);
      const dy = wrappedDelta(y, player.transform.y, HEIGHT);
      const aim = Math.atan2(dy, dx);
      // Skip inward shots whose path would cut through the shield envelope.
      const relative = aim - orbit.angle;
      if (
        Math.cos(relative) < 0 &&
        Math.abs(Math.sin(relative)) * orbit.radius < CLEARANCE
      ) {
        continue;
      }
      transform.rotation = aim;
      targeting.locked = true;
      targeting.fireAt = world.time + LOCK_MS;
      onCue?.({ kind: 'lock', time: world.time, x });
    }
  }
});
