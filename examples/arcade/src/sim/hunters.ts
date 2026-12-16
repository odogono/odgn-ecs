import type { FrameSystem } from '@odgn/ecs/loop';

import {
  SECTOR,
  displacement,
  distanceTo,
  wrap,
  wrappedLerp,
  type Position
} from './arena';
import { CASTLE, TAU, launchBolt, outerRadius } from './castle';
import type { ArcadeWorld } from './components';
import type { SimOptions } from './sim';

export const HUNTER_LOCK_MS = 500;
const PATROL_RADIUS = 260;
const PATROL_SPIN = 0.5;
const INTERCEPT_SPEED = 245;

type Pose = Position & { rotation: number };

// The squadron's transform is the centre of a turning V, independent of
// any surviving fighter. The two wings trail the nose on opposite sides.
const station = (centre: Pose, wing: number) => {
  const angle = centre.rotation;
  const radius = PATROL_RADIUS + 65 * wing;
  const trail = wing ? 72 : 0;
  return {
    rotation: angle + Math.PI / 2,
    x: wrap(
      centre.x + radius * Math.cos(angle) + trail * Math.sin(angle),
      SECTOR.width
    ),
    y: wrap(
      centre.y + radius * Math.sin(angle) - trail * Math.cos(angle),
      SECTOR.height
    )
  };
};

export const spawnSquadron = (
  world: ArcadeWorld,
  startsAt: number,
  destination: Position
) => {
  const centre = {
    rotation: Math.PI / 2,
    x: wrappedLerp(CASTLE.x, destination.x, 0.5, SECTOR.width),
    y: wrappedLerp(CASTLE.y, destination.y, 0.5, SECTOR.height)
  };
  const group = world.create({
    squadron: { engaged: false, nextAttack: startsAt, startsAt },
    transform: centre
  });
  for (const wing of [0, -1, 1]) {
    world.create({
      collider: { radius: 16 },
      health: { current: 1, max: 1 },
      hunter: { squadron: group.id, wing },
      targeting: { fireAt: startsAt, interval: 3200, locked: false },
      transform: station(centre, wing),
      velocity: { spin: 0, x: 0, y: 0 }
    });
  }
};

export const hunters = (world: ArcadeWorld) =>
  world.queryAll({
    with: ['hunter', 'collider', 'health', 'transform', 'targeting', 'velocity']
  });

type Fighter = ReturnType<typeof hunters>[number];

const steer = (
  fighter: Fighter,
  heading: number,
  speed: number,
  dt: number
) => {
  const { transform, velocity } = fighter;
  const delta = heading - transform.rotation;
  const turn = Math.atan2(Math.sin(delta), Math.cos(delta));
  transform.rotation += Math.max(-4 * dt, Math.min(4 * dt, turn));
  velocity.x = speed * Math.cos(transform.rotation);
  velocity.y = speed * Math.sin(transform.rotation);
};

const rejoin = (fighter: Fighter, centre: Pose, dt: number) => {
  const slot = station(centre, fighter.hunter.wing);
  const delta = displacement(fighter.transform, slot, SECTOR);
  // Match the station's tangential velocity as the positional error falls.
  const radial = displacement(centre, slot, SECTOR);
  const x = 3 * delta.x - radial.y * PATROL_SPIN;
  const y = 3 * delta.y + radial.x * PATROL_SPIN;
  steer(fighter, Math.atan2(y, x), Math.min(300, Math.hypot(x, y)), dt);
};

const intercept = (
  world: ArcadeWorld,
  fighter: Fighter,
  squadron: { nextAttack: number },
  player: { transform: Position; velocity: Position },
  dt: number,
  onCue: SimOptions['onCue']
) => {
  const { hunter, targeting, transform } = fighter;
  const side = hunter.wing || 1;
  const now = world.time;
  const { x, y } = displacement(transform, player.transform, SECTOR);
  const range = Math.hypot(x, y);
  if (targeting.locked) {
    if (now >= targeting.fireAt) {
      // A source of zero makes this bolt independent of any castle.
      launchBolt(world, transform, 0, 20, 360, 1800);
      onCue?.({ kind: 'bolt', time: now, x: transform.x });
      targeting.locked = false;
      targeting.fireAt = now + targeting.interval;
      hunter.breakUntil = now + 1200;
    }
    return;
  }
  if (range < 155 && now >= hunter.breakUntil) {
    hunter.breakUntil = now + 1050;
  }
  if (now < hunter.breakUntil) {
    steer(fighter, transform.rotation + side * 1.65 * dt, INTERCEPT_SPEED, dt);
    return;
  }
  const aim = Math.atan2(
    y + player.velocity.y * 0.45,
    x + player.velocity.x * 0.45
  );
  const liningUp =
    range > 220 &&
    range < 485 &&
    now >= squadron.nextAttack &&
    now >= targeting.fireAt;
  const flank = hunter.wing * Math.min(0.65, Math.max(0, (range - 300) / 400));
  steer(fighter, liningUp ? aim : aim + flank, INTERCEPT_SPEED, dt);
  if (liningUp && Math.cos(transform.rotation - aim) > 0.9999) {
    // Commit to a straight run. The pilot can dodge the displayed line.
    targeting.locked = true;
    targeting.fireAt = now + HUNTER_LOCK_MS;
    squadron.nextAttack = now + 900;
    fighter.velocity.x = 130 * Math.cos(transform.rotation);
    fighter.velocity.y = 130 * Math.sin(transform.rotation);
    onCue?.({ kind: 'lock', time: now, x: transform.x });
  }
};

// After siege, so a hit cancels even a shot due on this Frame.
export const createHunters = (
  onCue: SimOptions['onCue']
): FrameSystem<ArcadeWorld> => ({
  name: 'hunters',
  run: (world, dtMs) => {
    const groups = world.queryAll({ with: ['squadron', 'transform'] });
    if (!groups.length) {
      return;
    }
    const player = world.query({ with: ['ship', 'transform', 'velocity'] });
    const cores = world.queryAll({ with: ['castle', 'transform'] });
    const active = hunters(world);
    const now = world.time;
    const dt = dtMs / 1000;
    for (const group of groups) {
      const { squadron, transform: centre } = group;
      const members = active.filter(f => f.hunter.squadron === group.id);
      if (
        !members.length ||
        !cores.length ||
        !player ||
        player.ship.lives <= 0
      ) {
        for (const member of members) {
          world.delete(member);
        }
        world.delete(group);
        continue;
      }
      if (now < squadron.startsAt) {
        continue;
      }
      centre.rotation = (centre.rotation + PATROL_SPIN * dt) % TAU;
      // Leave the castle approaches to their own defences. Different entry
      // and exit distances keep a ship on the boundary from retriggering alarms.
      const alert =
        !player.ship.destroyedAt &&
        !player.ship.invulnerable &&
        cores.every(
          c =>
            distanceTo(c.transform, player.transform, SECTOR) >
            (squadron.engaged ? 390 : 490)
        ) &&
        members.some(
          f =>
            distanceTo(f.transform, player.transform, SECTOR) <
            (squadron.engaged ? 900 : 630)
        );
      if (alert && !squadron.engaged) {
        onCue?.({ kind: 'intercept', time: now, x: members[0]!.transform.x });
        squadron.nextAttack = now + 450;
      }
      squadron.engaged = alert;
      for (const fighter of members) {
        const { hunter, targeting, transform } = fighter;
        // Turn tangentially outside the shields, including on the return leg.
        const obstacle = cores.find(
          c =>
            distanceTo(transform, c.transform, SECTOR) <
            outerRadius(c.castle.role) + 105
        );
        if (obstacle) {
          const away = displacement(obstacle.transform, transform, SECTOR);
          const cross =
            away.x * Math.sin(transform.rotation) -
            away.y * Math.cos(transform.rotation);
          targeting.locked = false;
          steer(
            fighter,
            Math.atan2(away.y, away.x) + (cross < 0 ? -1 : 1) * 1.32,
            160,
            dt
          );
          continue;
        }
        if (!alert) {
          targeting.locked = false;
          hunter.breakUntil = 0;
          rejoin(fighter, centre, dt);
          continue;
        }
        intercept(world, fighter, squadron, player, dt, onCue);
      }
    }
  }
});
