import type { Position } from './arena';
import type { ArcadeWorld } from './components';

export const CHAIN_MS = 2500;
export const MAX_MULTIPLIER = 5;
export const PICKUP_MS = 7000;
export const POWERS = ['twin', 'rapid', 'shield'] as const;
export type Power = (typeof POWERS)[number];
export const POWER_MS = { rapid: 7000, shield: 5000, twin: 7000 };
export type PowerUp = { expiresAt: number; kind: Power };
export type Combo = { expiresAt: number; multiplier: number };

export const chain = (combo: Combo, now: number, points: number) => {
  combo.multiplier =
    now < combo.expiresAt ? Math.min(MAX_MULTIPLIER, combo.multiplier + 1) : 1;
  combo.expiresAt = now + CHAIN_MS;
  return points * combo.multiplier;
};

// Release the first pickup early. Stagger the rewards by wave so even
// a quick breach changes which power the player sees next.
export const dropFor = (wave: number, broken: number) =>
  (broken - 1) % 4 === 0
    ? POWERS[(wave - 1 + (broken - 1) / 4) % POWERS.length]
    : undefined;

export const spawnPickup = (
  world: ArcadeWorld,
  kind: Power,
  { x, y }: { x: number; y: number },
  spin: number,
  origin: Position
) => {
  // Outward drift plus a little momentum from the spinning ring.
  const angle = Math.atan2(y - origin.y, x - origin.x) + spin * 1.45;
  world.create({
    collider: { radius: 17 },
    powerUp: { expiresAt: world.time + PICKUP_MS, kind },
    transform: { rotation: 0, x, y },
    velocity: { spin: 1.3, x: 130 * Math.cos(angle), y: 130 * Math.sin(angle) }
  });
};

export const pickups = (world: ArcadeWorld) =>
  world.queryAll({
    with: ['powerUp', 'collider', 'transform'],
    without: ['ship']
  });
