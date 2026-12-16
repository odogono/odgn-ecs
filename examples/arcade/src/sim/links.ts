import { CASTLE, OUTPOST, spawnCastle, type getCastles } from './castle';
import type { ArcadeWorld, Supply } from './components';
import { spawnSquadron } from './hunters';
import type { Rng } from './rng';
import { spawnSentries } from './sentries';

// Both feeds cross the horizontal seam. The repair feed also wraps vertically.
const satellites = [
  { kind: 'repair', origin: { x: 4050, y: 2260 } },
  { kind: 'mines', origin: { x: 4150, y: 1390 } }
] as const;

export const spawnDefences = (
  world: ArcadeWorld,
  rng: Rng,
  wave: number,
  sector: boolean
) => {
  const linked = sector && wave % 2 === 0;
  const primary = spawnCastle(
    world,
    rng,
    wave,
    CASTLE,
    linked ? 'fortress' : 'standard'
  );
  spawnSentries(world, primary.sentries, primary.launchAt, primary);
  if (!sector) {
    return;
  }
  // Alternate the guarded link on successive fortress sectors.
  const destination = linked
    ? satellites[(wave / 2 - 1) % satellites.length]!.origin
    : OUTPOST;
  spawnSquadron(world, primary.launchAt, destination);
  if (!linked) {
    const outpost = spawnCastle(world, rng, wave + 1, OUTPOST);
    spawnSentries(world, outpost.sentries, outpost.launchAt, outpost);
    return;
  }
  for (const [i, { kind, origin }] of satellites.entries()) {
    const source = spawnCastle(world, rng, wave + i + 1, origin, 'satellite');
    primary.health.max++;
    primary.health.current++;
    world.create({
      powerLink: { kind, source: source.id, target: primary.id }
    });
  }
};

export const powerLinks = (world: ArcadeWorld) =>
  world.queryAll({ with: ['powerLink'] });

export type Feed = { kind: Supply; target: number };

// Siege runs before repairs and mine launches. Cut power immediately, even
// when the next repair or launch was due on the very same Frame.
export const severLinks = (
  world: ArcadeWorld,
  castles: ReturnType<typeof getCastles>,
  id: number
) => {
  for (const link of powerLinks(world)) {
    const { kind, source, target } = link.powerLink;
    if (source !== id && target !== id) {
      continue;
    }
    if (source === id) {
      const fortress = castles.find(c => c.id === target)!;
      // A cut strips one remaining layer, but only a direct hit kills the core.
      fortress.health.max--;
      fortress.health.current = Math.max(1, fortress.health.current - 1);
      fortress.castle.shieldUntil = 0;
      if (kind === 'repair') {
        fortress.disableRepairs();
      } else {
        fortress.mineSpawner.limit = 0;
      }
    }
    world.delete(link);
  }
};
