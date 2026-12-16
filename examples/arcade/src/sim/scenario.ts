import {
  CLASSIC,
  HEIGHT,
  SECTOR,
  WIDTH,
  distanceTo,
  type Position
} from './arena';
import { INTRO_MS, LAUNCH, LAUNCH_SPEED, launchPoint } from './castle';
import type { ArcadeWorld, Player } from './components';
import { spawnDefences } from './links';
import type { Rng } from './rng';
import type { SimOptions } from './sim';

const ASTEROID_RADIUS = [0, 12, 24, 48];

export const spawnAsteroid = (
  world: ArcadeWorld,
  rng: Rng,
  size: number,
  x?: number,
  y?: number
) => {
  const angle = rng() * Math.PI * 2;
  const speed = 30 + rng() * 60 * (4 - size);
  world.create({
    asteroid: { size },
    collider: { radius: ASTEROID_RADIUS[size]! },
    transform: {
      rotation: rng() * Math.PI * 2,
      // Large asteroids arrive at the sides, clear of the ship.
      x: x ?? (rng() < 0.5 ? rng() * WIDTH * 0.2 : WIDTH * (0.8 + rng() * 0.2)),
      y: y ?? rng() * HEIGHT
    },
    velocity: {
      spin: (rng() - 0.5) * 2,
      x: Math.cos(angle) * speed,
      y: Math.sin(angle) * speed
    }
  });
};

const resetMotion = (s: Player, position: Position) => {
  s.transform.x = position.x;
  s.transform.y = position.y;
  s.velocity.x = 0;
  s.velocity.y = 0;
};

// Keep the recorded asteroid rules independent of the playable modes.
export const createScenario = (
  world: ArcadeWorld,
  rng: Rng,
  options: SimOptions
) => {
  if (options.scenario === 'asteroids') {
    const spawn = { x: WIDTH / 2, y: HEIGHT / 2 };
    return {
      adjustVelocity(v: Position) {
        v.x *= 0.995;
        v.y *= 0.995;
      },
      arena: CLASSIC,
      canControl: () => true,
      castle: false,
      initialWave: 0,
      respawn: (s: Player) => resetMotion(s, spawn),
      sector: false,
      spawn,
      startWave(s: Player) {
        for (let i = 0; i < 3 + s.ship.wave; i++) {
          spawnAsteroid(world, rng, 3);
        }
      }
    };
  }

  const sector = options.scenario === 'sector';
  const arena = sector ? SECTOR : CLASSIC;
  return {
    adjustVelocity(v: Position, thrust: boolean) {
      if (sector && thrust) {
        const speed = Math.hypot(v.x, v.y);
        if (speed > 480) {
          v.x *= 480 / speed;
          v.y *= 480 / speed;
        }
      }
    },
    arena,
    canControl() {
      const core = world.query({ with: ['castle'] });
      return !!core && world.time >= core.castle.launchAt;
    },
    castle: true,
    initialWave:
      sector && options.practice === 'linked'
        ? 1
        : !sector && options.practice === 'hive'
          ? 2
          : 0,
    planRespawn(s: Player, fallen?: Position) {
      if (!sector) {
        return;
      }
      if (fallen) {
        const lost = launchPoint(fallen);
        if (s.ship.respawnX !== lost.x || s.ship.respawnY !== lost.y) {
          return;
        }
      }
      const nearest = world
        .queryAll({ with: ['castle', 'transform'] })
        .reduce((a, b) =>
          distanceTo(s.transform, b.transform, arena) <
          distanceTo(s.transform, a.transform, arena)
            ? b
            : a
        );
      const home = launchPoint(nearest.transform);
      s.ship.respawnX = home.x;
      s.ship.respawnY = home.y;
    },
    respawn(s: Player) {
      resetMotion(
        s,
        sector ? { x: s.ship.respawnX, y: s.ship.respawnY } : LAUNCH
      );
      s.transform.rotation = 0;
    },
    sector,
    spawn: LAUNCH,
    startWave(s: Player, dtMs: number) {
      spawnDefences(world, rng, s.ship.wave, sector);
      s.ship.destroyedAt = 0;
      s.ship.cooldown = 0;
      resetMotion(s, LAUNCH);
      // Coast through the entrance and arrive at LAUNCH at full speed.
      s.transform.rotation = -Math.PI / 2;
      s.transform.y += (LAUNCH_SPEED * (INTRO_MS + dtMs)) / 1000;
      s.velocity.y = -LAUNCH_SPEED;
    }
  };
};
