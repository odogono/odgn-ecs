// All castles share the same three radii and assembly sequence. Spin is
// clockwise in radians per second, listed from the innermost ring out.
const castles = [
  {
    armour: [3, 3, 3],
    fireMs: 1400,
    mineMs: 2500,
    mines: 3,
    name: 'Citadel',
    repairMs: 4000,
    spin: [0.48, -0.34, 0.23]
  },
  {
    armour: [3, 3, 2],
    fireMs: 1300,
    mineMs: 2350,
    mines: 3,
    name: 'Vortex',
    repairMs: 4000,
    spin: [-0.57, -0.35, -0.325]
  },
  {
    armour: [3, 3, 3],
    fireMs: 1350,
    mineMs: 1700,
    mines: 1,
    name: 'Hive',
    repairMs: 3800,
    spin: [-0.45, 0.38, -0.27]
  },
  {
    armour: [3, 4, 3],
    fireMs: 1050,
    mineMs: 2100,
    mines: 3,
    name: 'Bastion',
    repairMs: 3300,
    spin: [0.51, -0.3, 0.25]
  }
] as const;

export type CastleName = (typeof castles)[number]['name'];
export const MAX_PLATE_HP = Math.max(...castles.flatMap(c => c.armour));

export const castleForWave = (wave: number) =>
  castles[(wave - 1) % castles.length]!;

export const wavePlan = (wave: number) => {
  const castle = castleForWave(wave);
  // Bound the pace so even the narrowest plates still allow a breach.
  const cycle = Math.min(4, Math.floor((wave - 1) / castles.length));
  return {
    ...castle,
    fireMs: castle.fireMs - cycle * 60,
    mineMs: castle.mineMs - cycle * 100,
    points: 500 + 100 * (wave - 1),
    repairMs: castle.repairMs - cycle * 150,
    // Start with a clear perimeter, then introduce a second guard on Bastion.
    sentries: wave === 1 ? 0 : wave >= 6 || castle.name === 'Bastion' ? 2 : 1,
    spin: castle.spin.map(speed => speed * (1 + cycle * 0.02))
  };
};
