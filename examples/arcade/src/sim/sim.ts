import type { DatabaseType } from '@odgn/ecs-sqlite';
import { removeComponent } from '@odgn/ecs/component';
import { runEvents, scheduleEvent } from '@odgn/ecs/events';
import { createFrameLoop, type FrameSystem } from '@odgn/ecs/loop';
import { createWorld } from '@odgn/ecs/world';

import {
  HEIGHT,
  WIDTH,
  distanceTo,
  forEachWrappedPosition,
  wrap,
  wrappedDelta,
  type Position
} from './arena';
import {
  CORE_SHIELD_MS,
  FLIGHT_MS,
  INTRO_MS,
  createCastleFire,
  getCastles,
  rebound,
  regeneration,
  slowBolt,
  snapshotRings,
  type Contact,
  type RingState
} from './castle';
import { arcadeComponents, type CastleRole, type Player } from './components';
import {
  clearDebris,
  debris,
  fragments,
  queueDebris,
  shatter,
  type Fragment
} from './debris';
import { createHunters, hunters } from './hunters';
import { powerLinks, severLinks, type Feed } from './links';
import { createMines } from './mines';
import {
  POWER_MS,
  chain,
  dropFor,
  pickups,
  spawnPickup,
  type Combo,
  type Power,
  type PowerUp
} from './rewards';
import { createRng } from './rng';
import { createScenario, spawnAsteroid } from './scenario';
import { createSentryFire, patrol, sentries } from './sentries';
import { burst, createSwarm, drones } from './swarm';

export const FRAME_MS = 1000 / 60;
export { HEIGHT, WIDTH } from './arena';

const ASTEROID_SCORE = [0, 100, 50, 20];
const BULLET_RADIUS = 2;
const BULLET_SPEED = 600;
const BULLET_TTL = 1000;
const FIRE_COOLDOWN = 130;
const SHIP_RADIUS = 14;
const THRUST = 300;
const TURN_SPEED = 4;
export const BREAKUP_MS = 800;
export const REBUILD_MS = 650;
export const RESPAWN_MS = BREAKUP_MS + REBUILD_MS;
const INVULNERABLE_MS = 2000;
const WAVE_DELAY_MS = 1500;
const CELL = 64;

export type InputState = { fire: boolean; thrust: boolean; turn: number };

export type ArcadeImpact = {
  time: number;
  x: number;
  y: number;
} & (
  | { deflection: number; kind: 'hit' | 'break'; normal: number }
  | {
      kind:
        | 'debris'
        | 'drone'
        | 'armour'
        | 'hunter'
        | 'rebound'
        | 'ship'
        | 'mine'
        | 'sentry'
        | 'sentryHit';
    }
);

/** Transient actions that can start and finish between Worker snapshots. */
export type ArcadeCue = {
  kind:
    | 'swarm'
    | 'shot'
    | 'charge'
    | 'bolt'
    | 'mineLaunch'
    | 'homing'
    | 'pickup'
    | 'lock'
    | 'intercept';
  time: number;
  x: number;
};

export type Practice = 'hive' | 'linked';
export type SimOptions = {
  /** SQLite driver. Use sqliteOptions() to register SQLite before passing dbType or path. */
  dbType?: DatabaseType;
  /** Benchmark only: the ship never loses a life */
  godMode?: boolean;
  onCue?: (cue: ArcadeCue) => void;
  onImpact?: (impact: ArcadeImpact) => void;
  /** SQLite file or ':memory:'. Omit both path and dbType for private memory. */
  path?: string;
  practice?: Practice;
  scenario?: 'castle' | 'asteroids' | 'sector';
  seed?: number;
  /**
   * Benchmark only: hold the asteroid count at this, so a long run measures
   * the same load throughout. Each Frame tops it up, and a hit splits an
   * asteroid only into the room left under it.
   */
  steadyAsteroids?: number;
  swarmSize?: number;
  /** The benchmark disables cross-edge hits to replay its original scenario. */
  wrapCollisions?: boolean;
};

export type EntityKind =
  | Power
  | 'asteroid'
  | 'bolt'
  | 'bullet'
  | 'debris'
  | 'drone'
  | 'hunter'
  | 'mine'
  | 'sentry'
  | 'ship';

export type SnapshotEntry = {
  expiresAt?: number;
  fireAt?: number;
  homing?: boolean;
  hp?: number;
  id: number;
  kind: EntityKind;
  radius: number;
  rotation: number;
  x: number;
  y: number;
};

export type CastleState = Position & {
  armour?: { hp: number; shieldUntil: number };
  charge?: { angle: number; fireAt: number };
  explosionAt?: number;
  feed?: Feed;
  id: number;
  rings: RingState[];
  role: CastleRole;
  variant: number;
};

export type Snapshot = {
  castles?: CastleState[];
  charge?: { angle: number; fireAt: number };
  combo?: Combo;
  corePoints?: number;
  entities: SnapshotEntry[];
  explosionAt?: number;
  invulnerable?: boolean;
  launchAt?: number;
  lives: number;
  powerUp?: PowerUp;
  respawn?: Position;
  rings?: RingState[];
  score: number;
  time: number;
  velocity?: Position;
  wave: number;
  wreck?: { rotation: number; time: number; x: number; y: number };
};

const cellKey = (gx: number, gy: number) => gy * 1024 + gx;

export const createSim = async (options: SimOptions = {}) => {
  const {
    dbType,
    godMode = false,
    onCue,
    onImpact,
    path,
    seed = 1,
    steadyAsteroids = 0,
    wrapCollisions = true
  } = options;
  const rng = createRng(seed);
  const overlaps = (
    {
      collider,
      transform
    }: { collider: { radius: number }; transform: Position },
    position: Position,
    radius: number
  ) => distanceTo(transform, position, arena) < collider.radius + radius;

  const world = await createWorld(arcadeComponents, {
    ...(dbType ? { dbType } : {}),
    ...(path ? { path } : {})
  });
  type W = typeof world;

  const rules = createScenario(world, rng, options);
  const { arena, castle, sector } = rules;

  const ship = world.create({
    collider: { radius: SHIP_RADIUS },
    input: { fire: false, thrust: false, turn: 0 },
    ship: {
      cooldown: 0,
      invulnerable: false,
      lives: 3,
      score: 0,
      wave: rules.initialWave
    },
    transform: { rotation: -Math.PI / 2, ...rules.spawn },
    velocity: { spin: 0, x: 0, y: 0 }
  });

  const getShip = () =>
    world.query({
      entity: ship,
      maybe: castle ? ['powerUp', 'combo'] : [],
      with: ['ship', 'input', 'transform', 'velocity']
    });

  const control: FrameSystem<W> = {
    name: 'control',
    run: (w, dtMs) => {
      const e = getShip();
      if (!e || e.ship.lives <= 0 || e.ship.destroyedAt) {
        return;
      }
      if (!rules.canControl()) {
        return;
      }
      const dt = dtMs / 1000;
      const { input, ship: s, transform: t, velocity: v } = e;
      t.rotation += input.turn * TURN_SPEED * dt;
      if (input.thrust) {
        v.x += Math.cos(t.rotation) * THRUST * dt;
        v.y += Math.sin(t.rotation) * THRUST * dt;
      }
      rules.adjustVelocity(v, input.thrust);
      s.cooldown = Math.max(0, s.cooldown - dtMs);
      if (input.fire && s.cooldown === 0) {
        const power =
          e.powerUp && e.powerUp.expiresAt > w.time
            ? e.powerUp.kind
            : undefined;
        s.cooldown = power === 'rapid' ? FIRE_COOLDOWN / 2 : FIRE_COOLDOWN;
        onCue?.({ kind: 'shot', time: w.time, x: t.x });
        const dx = Math.cos(t.rotation),
          dy = Math.sin(t.rotation);
        const fire = (offset: number) =>
          w.create({
            bullet: { ttl: BULLET_TTL },
            collider: { radius: BULLET_RADIUS },
            transform: {
              rotation: t.rotation,
              x: t.x + dx * SHIP_RADIUS - dy * offset,
              y: t.y + dy * SHIP_RADIUS + dx * offset
            },
            velocity: {
              spin: 0,
              x: v.x + dx * BULLET_SPEED,
              y: v.y + dy * BULLET_SPEED
            }
          });
        if (power === 'twin') {
          fire(-8);
          fire(8);
        } else {
          fire(0);
        }
      }
    }
  };

  const movement: FrameSystem<W> = {
    name: 'movement',
    run: (w, dtMs) => {
      const dt = dtMs / 1000;
      for (const { transform: t, velocity: v } of w.queryAll({
        with: ['transform', 'velocity']
      })) {
        t.x = wrap(t.x + v.x * dt, arena.width);
        t.y = wrap(t.y + v.y * dt, arena.height);
        if (v.spin !== 0) {
          t.rotation += v.spin * dt;
        }
      }
    }
  };

  const bullets: FrameSystem<W> = {
    name: 'bullets',
    run: (w, dtMs) => {
      for (const e of w.queryAll({ with: ['bullet'] })) {
        e.bullet.ttl -= dtMs;
        if (e.bullet.ttl <= 0) {
          w.delete(e);
        }
      }
    }
  };

  const respawn = (s: Player) => {
    rules.respawn(s);
    s.ship.invulnerable = true;
    scheduleEvent(world, 'ship:vulnerable', {}, world.time + INVULNERABLE_MS);
  };

  const loseLife = (s: Player) => {
    s.ship.lives -= 1;
    if (!castle) {
      respawn(s);
      return;
    }
    if (s.combo) {
      removeComponent(s, 'combo');
    }
    if (s.powerUp) {
      removeComponent(s, 'powerUp');
    }
    // Keep moving the invisible ship so its debris inherits its momentum.
    s.ship.destroyedAt = world.time;
    if (s.ship.lives > 0) {
      rules.planRespawn?.(s);
      scheduleEvent(world, 'ship:respawn', {}, world.time + RESPAWN_MS);
    }
    onImpact?.({
      kind: 'ship',
      time: world.time,
      x: s.transform.x,
      y: s.transform.y
    });
  };

  // Collect and resolve contacts on the same ship proxy. A newly added
  // shield must protect against a bolt on this very Frame, before flush.
  const collect = (ship: Player) => {
    for (const item of pickups(world)) {
      const { expiresAt, kind } = item.powerUp;
      if (world.time >= expiresAt) {
        world.delete(item);
      } else if (
        !ship.ship.destroyedAt &&
        overlaps(item, ship.transform, SHIP_RADIUS)
      ) {
        ship.powerUp = { expiresAt: world.time + POWER_MS[kind], kind };
        onCue?.({ kind: 'pickup', time: world.time, x: item.transform.x });
        world.delete(item);
      }
    }
  };

  const siege: FrameSystem<W> = {
    name: 'siege',
    run: (w, dtMs) => {
      const targets = getCastles(w);
      const nearest = (p: Position) =>
        targets.reduce((a, b) =>
          distanceTo(p, b.transform, arena) < distanceTo(p, a.transform, arena)
            ? b
            : a
        );
      const s = getShip();
      if (
        !targets.length ||
        w.time < targets[0]!.castle.launchAt ||
        !s ||
        s.ship.lives <= 0
      ) {
        return;
      }
      // Remove expired components on the last ship query that loads them
      // this Frame, so later queries cannot reload the pre-flush rows.
      if (s.combo && w.time >= s.combo.expiresAt) {
        removeComponent(s, 'combo');
      }
      if (s.powerUp && w.time >= s.powerUp.expiresAt) {
        removeComponent(s, 'powerUp');
      }
      collect(s);
      const award = (points: number) => {
        if (s.ship.destroyedAt) {
          s.ship.score += points;
          return;
        }
        s.combo ??= { expiresAt: 0, multiplier: 0 };
        s.ship.score += chain(s.combo, w.time, points);
      };
      const protectedShip =
        godMode || s.ship.invulnerable || s.powerUp?.kind === 'shield';
      // Defer drops until all shots resolve. The last core clears the field.
      const drops: {
        kind: Power;
        origin: Position;
        position: Position;
        spin: number;
      }[] = [];
      const shots = w.queryAll({
        with: ['bullet', 'collider', 'transform', 'velocity']
      });
      type Shot = (typeof shots)[number];
      const shotHit = (
        { collider, transform, velocity }: Shot,
        target: (typeof targets)[number]
      ) =>
        target.hit(transform, collider.radius, {
          x: transform.x - (velocity.x * dtMs) / 1000,
          y: transform.y - (velocity.y * dtMs) / 1000
        });
      const plateSparks = (
        { collider, transform, velocity }: Shot,
        { depth, nx, ny }: Contact,
        kind: 'hit' | 'break'
      ) => {
        const offset = depth - collider.radius;
        // Reflection preserves the tangential component and reverses the normal one.
        const tangent = nx * velocity.y - ny * velocity.x;
        const incoming = -(nx * velocity.x + ny * velocity.y);
        onImpact?.({
          deflection: Math.atan2(tangent, Math.max(0, incoming)),
          kind,
          normal: Math.atan2(ny, nx),
          time: w.time,
          x: transform.x + nx * offset,
          y: transform.y + ny * offset
        });
      };
      const bolts: typeof shots = [];
      const shards = sector ? fragments(w) : [];
      // Defer new entities until the last hit is known. A final kill or
      // game over must also cancel debris created in this very Frame.
      const broken: Fragment[] = [];
      const breaks: { origin: Position; rings: RingState[] }[] = [];
      const smash = (shard: Fragment) => {
        onImpact?.({
          kind: 'debris',
          time: w.time,
          x: shard.transform.x,
          y: shard.transform.y
        });
        broken.push(shard);
      };
      let flock = drones(w);
      let guards = [...sentries(w), ...(sector ? hunters(w) : [])];
      let activeMines = w.queryAll({
        with: ['mine', 'transform', 'collider']
      });
      for (const b of shots) {
        if (b.bullet.hostile) {
          bolts.push(b);
          continue;
        }
        const target = nearest(b.transform);
        const hit = shotHit(b, target);
        if (!hit) {
          const shardIndex = shards.findIndex(d =>
            overlaps(d, b.transform, b.collider.radius)
          );
          if (shardIndex !== -1) {
            smash(shards.splice(shardIndex, 1)[0]!);
            award(15);
            w.delete(b);
            continue;
          }
          const drone = flock.find(d =>
            overlaps(d, b.transform, b.collider.radius)
          );
          if (drone) {
            award(10 * burst(w, flock, drone, arena, onImpact));
            w.delete(b);
            continue;
          }
          const guard = guards.find(
            g =>
              g.health.current > 0 &&
              overlaps(g, b.transform, b.collider.radius)
          );
          if (guard) {
            const destroyed = --guard.health.current === 0;
            onImpact?.({
              kind:
                'hunter' in guard
                  ? 'hunter'
                  : destroyed
                    ? 'sentry'
                    : 'sentryHit',
              time: w.time,
              x: guard.transform.x,
              y: guard.transform.y
            });
            if (destroyed) {
              award('hunter' in guard ? 75 : 50);
              w.delete(guard);
            }
            w.delete(b);
            continue;
          }
          const index = activeMines.findIndex(m =>
            overlaps(m, b.transform, b.collider.radius)
          );
          if (index >= 0) {
            // Remove it from this Frame's collision list as well as the World.
            const mine = activeMines.splice(index, 1)[0]!;
            onImpact?.({
              kind: 'mine',
              time: w.time,
              x: mine.transform.x,
              y: mine.transform.y
            });
            award(25);
            w.delete(mine);
            w.delete(b);
          }
          continue;
        }
        if (hit.plate) {
          target.damagePlate(hit.plate);
          plateSparks(
            b,
            hit.contact,
            hit.plate.health.current ? 'hit' : 'break'
          );
          if (hit.plate.health.current === 0) {
            award(10);
            const kind = dropFor(
              target.castle.variant,
              ++target.castle.platesBroken
            );
            if (kind) {
              drops.push({
                kind,
                origin: target.transform,
                position: b.transform,
                spin: hit.ring.velocity.spin
              });
            }
          }
        }
        w.delete(b);
        if (hit.core) {
          if (hit.core.castle.shieldUntil > w.time) {
            onImpact?.({
              kind: 'rebound',
              time: w.time,
              x: b.transform.x,
              y: b.transform.y
            });
            continue;
          }
          if (--hit.core.health.current > 0) {
            hit.core.castle.shieldUntil = w.time + CORE_SHIELD_MS;
            onImpact?.({
              kind: 'armour',
              time: w.time,
              x: b.transform.x,
              y: b.transform.y
            });
            continue;
          }
          const points = hit.core.castle.points * (s.combo?.multiplier ?? 1);
          s.ship.score += points;
          if (s.combo) {
            removeComponent(s, 'combo');
          }
          const { x, y } = target.transform;
          const variant = target.castle.variant;
          const last = targets.length === 1;
          const blast = scheduleEvent(
            w,
            last ? 'wave:start' : 'blast:end',
            {},
            w.time + WAVE_DELAY_MS
          );
          blast.explosion = {
            points,
            role: target.castle.role,
            source: target.id,
            startedAt: w.time,
            variant,
            x,
            y
          };
          if (target.castle.role !== 'standard') {
            severLinks(w, targets, target.id);
          }
          if (!last) {
            breaks.push({
              origin: { x, y },
              rings: snapshotRings(w, target.id)
            });
          }
          target.destroy();
          if (!last) {
            targets.splice(targets.indexOf(target), 1);
            if (s.ship.destroyedAt && s.ship.lives > 0) {
              // Redirect the camera and the pending rebuild together.
              rules.planRespawn?.(s, { x, y });
            }
            // Keep the ship moving and resolve the rest of this Frame’s contacts.
            guards = guards.filter(
              g => 'hunter' in g || g.patrol.castle !== target.id
            );
            flock = flock.filter(d => d.drone.castle !== target.id);
            activeMines = activeMines.filter(m => m.mine.castle !== target.id);
            continue;
          }
          if (sector) {
            clearDebris(w);
          }
          // Keep the remaining boost time for the next playable Frame.
          if (s.powerUp) {
            s.powerUp.expiresAt += WAVE_DELAY_MS + INTRO_MS;
          }
          for (const item of pickups(w)) {
            w.delete(item);
          }
          s.velocity.x = 0;
          s.velocity.y = 0;
          for (const shot of w.queryAll({ with: ['bullet'] })) {
            w.delete(shot);
          }

          return;
        }
      }
      const impact = s.ship.destroyedAt
        ? undefined
        : nearest(s.transform).hit(s.transform, SHIP_RADIUS);
      if (impact?.plate) {
        rebound(s.transform, s.velocity, impact.ring, impact.contact);
        onImpact?.({
          kind: 'rebound',
          time: w.time,
          x: s.transform.x - impact.contact.nx * SHIP_RADIUS,
          y: s.transform.y - impact.contact.ny * SHIP_RADIUS
        });
      } else if (impact?.core && !protectedShip) {
        loseLife(s);
      }
      // A core hit takes priority over simultaneous enemy contacts.
      const checkContact = (
        enemy:
          | (typeof flock)[number]
          | (typeof bolts)[number]
          | (typeof activeMines)[number]
          | (typeof guards)[number]
      ) => {
        if (!s.ship.destroyedAt && overlaps(enemy, s.transform, SHIP_RADIUS)) {
          if ('drone' in enemy || 'patrol' in enemy || 'hunter' in enemy) {
            onImpact?.({
              kind:
                'drone' in enemy
                  ? 'drone'
                  : 'hunter' in enemy
                    ? 'hunter'
                    : 'sentry',
              time: w.time,
              x: enemy.transform.x,
              y: enemy.transform.y
            });
          }
          w.delete(enemy);
          if (!protectedShip) {
            loseLife(s);
          }
        }
      };
      for (const b of bolts) {
        // A moving or repaired plate can close the gap after launch.
        const target = targets.find(c => c.id === b.bullet.source);
        if (b.bullet.source && !target) {
          w.delete(b);
          continue;
        }
        const hit = shotHit(b, nearest(b.transform));
        if (hit?.plate) {
          plateSparks(b, hit.contact, 'hit');
          w.delete(b);
          continue;
        }
        if (target) {
          slowBolt(
            b.transform,
            b.velocity,
            target.transform,
            target.castle.role
          );
        }
        checkContact(b);
      }
      for (const shard of shards) {
        if (!s.ship.destroyedAt && overlaps(shard, s.transform, SHIP_RADIUS)) {
          smash(shard);
          if (!protectedShip) {
            loseLife(s);
          }
        }
      }
      for (const d of flock) {
        checkContact(d);
      }
      for (const mine of activeMines) {
        checkContact(mine);
      }
      for (const guard of guards) {
        if (guard.health.current > 0) {
          checkContact(guard);
        }
      }
      if (s.ship.lives > 0) {
        for (const shard of broken) {
          shatter(w, shard);
        }
        for (const { origin, rings } of breaks) {
          queueDebris(w, rings, origin);
        }
        for (const { kind, origin, position, spin } of drops) {
          spawnPickup(w, kind, position, spin, origin);
        }
      } else {
        if (sector) {
          clearDebris(w);
        }
        for (const item of pickups(w)) {
          w.delete(item);
        }
      }
    }
  };

  // A uniform grid rebuilt every Frame. Spatial indexing is the game's job;
  // the ECS only supplies iteration.
  const collision: FrameSystem<W> = {
    name: 'collision',
    run: w => {
      const asteroids = w.queryAll({
        with: ['asteroid', 'collider', 'transform']
      });
      type Asteroid = (typeof asteroids)[number];
      const grid = new Map<number, Asteroid[]>();
      const index = (a: Asteroid, x: number, y: number, r: number) => {
        for (let gx = Math.floor((x - r) / CELL); gx <= (x + r) / CELL; gx++) {
          for (
            let gy = Math.floor((y - r) / CELL);
            gy <= (y + r) / CELL;
            gy++
          ) {
            const key = cellKey(gx, gy);
            const cell = grid.get(key);
            if (cell) {
              cell.push(a);
            } else {
              grid.set(key, [a]);
            }
          }
        }
      };
      for (const a of asteroids) {
        const { x, y } = a.transform;
        if (wrapCollisions) {
          // Lookups use the other object's centre, so include its reach even
          // when only the ship or bullet crosses an edge or cell boundary.
          const reach =
            a.collider.radius + Math.max(SHIP_RADIUS, BULLET_RADIUS);
          forEachWrappedPosition(x, y, reach, (px, py) =>
            index(a, px, py, reach)
          );
        } else {
          index(a, x, y, a.collider.radius);
        }
      }

      const dead = new Set<number>();
      let live = asteroids.length;
      const hit = (x: number, y: number, radius: number) => {
        const cell = grid.get(
          cellKey(Math.floor(x / CELL), Math.floor(y / CELL))
        );
        for (const a of cell ?? []) {
          if (dead.has(a.id)) {
            continue;
          }
          const dx = wrapCollisions
            ? wrappedDelta(x, a.transform.x, WIDTH)
            : a.transform.x - x;
          const dy = wrapCollisions
            ? wrappedDelta(y, a.transform.y, HEIGHT)
            : a.transform.y - y;
          const rr = a.collider.radius + radius;
          if (dx * dx + dy * dy < rr * rr) {
            return a;
          }
        }
        return undefined;
      };

      const destroy = (a: Asteroid) => {
        dead.add(a.id);
        const { size } = a.asteroid;
        const { x, y } = a.transform;
        w.delete(a);
        live -= 1;
        const pieces =
          size === 1
            ? 0
            : steadyAsteroids > 0
              ? Math.max(0, Math.min(2, steadyAsteroids - live))
              : 2;
        for (let i = 0; i < pieces; i++) {
          spawnAsteroid(w, rng, size - 1, x, y);
        }
        live += pieces;
        return ASTEROID_SCORE[size]!;
      };

      let score = 0;
      for (const b of w.queryAll({
        with: ['bullet', 'collider', 'transform']
      })) {
        const a = hit(b.transform.x, b.transform.y, b.collider.radius);
        if (a) {
          w.delete(b);
          score += destroy(a);
        }
      }

      const s = getShip();
      if (!s) {
        return;
      }
      s.ship.score += score;
      if (godMode || s.ship.invulnerable || s.ship.lives <= 0) {
        return;
      }
      const a = hit(s.transform.x, s.transform.y, SHIP_RADIUS);
      if (a) {
        destroy(a);
        loseLife(s);
      }
    }
  };

  const waves: FrameSystem<W> = {
    name: 'waves',
    run: w => {
      const count = w.queryAll({ with: ['asteroid'] }).length;
      if (steadyAsteroids > 0) {
        for (let i = count; i < steadyAsteroids; i++) {
          spawnAsteroid(w, rng, 3);
        }
        return;
      }
      if (count > 0) {
        return;
      }
      const pending = w.queryAll({
        where: [['event', 'type', 'wave:start']],
        with: ['event']
      });
      if (pending.length === 0) {
        scheduleEvent(w, 'wave:start', {}, w.time + WAVE_DELAY_MS);
      }
    }
  };

  // Events are for one-off moments; per-Frame work stays in the systems.
  const events: FrameSystem<W> = {
    name: 'events',
    run: (w, dtMs) =>
      runEvents(
        w,
        ['wave:start', 'ship:respawn', 'ship:vulnerable', 'blast:end'],
        ({ type }) => {
          if (type === 'blast:end') {
            return;
          }
          const s = getShip();
          if (!s) {
            return;
          }
          if (type === 'ship:vulnerable') {
            s.ship.invulnerable = false;
          } else if (type === 'ship:respawn') {
            // A shot still in flight may have finished the wave.
            if (s.ship.lives > 0 && w.query({ with: ['castle'] })) {
              s.ship.destroyedAt = 0;
              s.ship.cooldown = 0;
              respawn(s);
            }
          } else {
            s.ship.wave += 1;
            rules.startWave(s, dtMs);
          }
        },
        // The Frame commits once, at its end
        { flush: false }
      )
  };

  // Mine timing must not change the starting angles of later waves.
  const castleFire = createCastleFire(onCue, arena);
  const sentryFire = createSentryFire(onCue, arena);
  const mines = createMines(createRng(seed + 1), onCue, arena);
  const loop = createFrameLoop(
    world,
    [
      events,
      control,
      movement,
      bullets,
      ...(castle
        ? [
            patrol,
            siege,
            ...(sector ? [debris] : []),
            regeneration,
            castleFire,
            sentryFire,
            mines,
            createSwarm(arena, onCue, options.swarmSize)
          ]
        : [collision, waves]),
      ...(sector ? [createHunters(onCue)] : [])
    ],
    { frameMs: FRAME_MS }
  );

  // The first wave starts at once.
  scheduleEvent(world, 'wave:start', {});
  if (!castle) {
    ship.ship.invulnerable = true;
    scheduleEvent(world, 'ship:vulnerable', {}, INVULNERABLE_MS);
  }
  world.flush();

  const setInput = (input: InputState) => {
    const e = getShip();
    if (e) {
      e.input.fire = input.fire;
      e.input.thrust = input.thrust;
      e.input.turn = input.turn;
    }
  };

  /** Runs one Frame, with this Frame's input */
  const frame = (input?: InputState) => {
    if (input) {
      setInput(input);
    }
    return loop.frame();
  };

  const snapshot = (): Snapshot => {
    const entities: SnapshotEntry[] = [];
    const push = (
      kind: EntityKind,
      e: {
        collider: { radius: number };
        id: number;
        transform: { rotation: number; x: number; y: number };
      },
      extra?: Pick<SnapshotEntry, 'homing' | 'fireAt' | 'hp'>
    ) =>
      entities.push({
        ...extra,
        id: e.id,
        kind,
        radius: e.collider.radius,
        rotation: e.transform.rotation,
        x: e.transform.x,
        y: e.transform.y
      });
    if (castle) {
      for (const d of world.queryAll({
        with: ['drone', 'transform', 'collider']
      })) {
        push('drone', d);
      }
      for (const item of pickups(world)) {
        push(item.powerUp.kind, item);
      }
      for (const e of world.queryAll({
        with: ['mine', 'collider', 'transform']
      })) {
        push('mine', e, { homing: e.mine.homing });
      }
      if (sector) {
        for (const d of world.queryAll({
          maybe: ['collider'],
          with: ['debris', 'transform']
        })) {
          entities.push({
            id: d.id,
            kind: 'debris',
            ...d.transform,
            expiresAt: d.debris.expiresAt,
            radius: d.collider?.radius ?? 0
          });
        }
        for (const fighter of hunters(world)) {
          push(
            'hunter',
            fighter,
            fighter.targeting.locked
              ? { fireAt: fighter.targeting.fireAt }
              : undefined
          );
        }
      }
      for (const guard of sentries(world)) {
        if (world.time >= guard.patrol.startsAt - FLIGHT_MS) {
          push('sentry', guard, {
            hp: guard.health.current,
            ...(guard.targeting.locked && { fireAt: guard.targeting.fireAt })
          });
        }
      }
    } else {
      for (const e of world.queryAll({
        with: ['asteroid', 'collider', 'transform']
      })) {
        push('asteroid', e);
      }
    }
    for (const e of world.queryAll({
      with: ['bullet', 'collider', 'transform']
    })) {
      push(e.bullet.hostile ? 'bolt' : 'bullet', e);
    }
    const s = getShip();
    if (s && s.ship.lives > 0 && !s.ship.destroyedAt) {
      push('ship', { ...s, collider: { radius: SHIP_RADIUS } });
    }
    const cores = castle
      ? world.queryAll({ with: ['castle', 'health', 'transform'] })
      : [];
    const feeds = new Map<number, Feed>();
    if (sector) {
      for (const {
        powerLink: { kind, source, target }
      } of powerLinks(world)) {
        feeds.set(source, { kind, target });
      }
    }
    const castles: CastleState[] = cores.map(
      ({ castle: state, health, id, transform }) => ({
        ...(state.role === 'fortress' && {
          armour: { hp: health.current, shieldUntil: state.shieldUntil }
        }),
        id,
        role: state.role,
        ...(feeds.has(id) && { feed: feeds.get(id)! }),
        rings: snapshotRings(world, id),
        variant: state.variant,
        x: transform.x,
        y: transform.y,
        ...(state.charging &&
          s &&
          s.ship.lives > 0 && {
            charge: { angle: transform.rotation, fireAt: state.fireAt }
          })
      })
    );
    const core = cores[0];
    const blasts = castle ? world.queryAll({ with: ['explosion'] }) : [];
    for (const { explosion } of blasts) {
      const { role, source, startedAt, variant, x, y } = explosion;
      castles.push({
        explosionAt: startedAt,
        id: source,
        rings: [],
        role,
        variant,
        x,
        y
      });
    }
    const blast = blasts.at(-1);
    return {
      ...(castle && { castles }),
      ...(sector &&
        s && {
          respawn: { x: s.ship.respawnX, y: s.ship.respawnY },
          velocity: { x: s.velocity.x, y: s.velocity.y }
        }),
      ...(castles[0]?.charge && { charge: castles[0].charge }),
      ...(castle && {
        invulnerable: s?.ship.invulnerable ?? false,
        rings: castles[0]?.rings ?? []
      }),
      ...(castle &&
        s &&
        s.ship.destroyedAt > 0 && {
          wreck: {
            rotation: s.transform.rotation,
            time: s.ship.destroyedAt,
            x: s.transform.x,
            y: s.transform.y
          }
        }),
      ...(core && { launchAt: core.castle.launchAt }),
      ...(s?.combo && { combo: { ...s.combo } }),
      ...(s?.powerUp && { powerUp: { ...s.powerUp } }),
      ...(blast && {
        corePoints: blast.explosion.points,
        ...(!core && { explosionAt: blast.explosion.startedAt })
      }),
      entities,
      lives: s?.ship.lives ?? 0,
      score: s?.ship.score ?? 0,
      time: world.time,
      wave: s?.ship.wave ?? 0
    };
  };

  return { frame, snapshot, world };
};

export type Sim = Awaited<ReturnType<typeof createSim>>;
