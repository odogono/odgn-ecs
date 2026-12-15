import { expect, test } from 'bun:test';

import { screenPosition } from '../browser/sector';
import { HEIGHT, SECTOR, WIDTH, type Position } from '../sim/arena';
import { CASTLE, LAUNCH, OUTPOST, RINGS, getCastles } from '../sim/castle';
import { RESPAWN_MS, type Sim } from '../sim/sim';
import { createBattle } from './battle';

const sector = () => createBattle({ scenario: 'sector', seed: 1 });
const pilot = (sim: Sim) =>
  sim.world.query({ with: ['ship', 'transform', 'velocity'] })!;
const shoot = (sim: Sim, { x, y }: Position) => {
  sim.world.create({
    bullet: { ttl: 1000 },
    collider: { radius: 2 },
    transform: { rotation: 0, x, y },
    velocity: { spin: 0, x: 0, y: 0 }
  });
};

test('sector movement, view projection and contacts wrap at the world edge only', async () => {
  const sim = await sector();
  const { world } = sim;
  const player = pilot(sim);
  player.transform.x = WIDTH - 1;
  player.transform.y = HEIGHT - 1;
  player.velocity.x = 180;
  player.velocity.y = 180;
  world.flush();
  sim.frame();
  expect(pilot(sim).transform).toMatchObject({ x: WIDTH + 2, y: HEIGHT + 2 });
  const ship = pilot(sim);
  ship.transform.x = SECTOR.width - 1;
  ship.transform.y = SECTOR.height - 1;
  world.flush();
  sim.frame();
  expect(pilot(sim).transform).toMatchObject({ x: 2, y: 2 });
  expect(pilot(sim).velocity).toMatchObject({ x: 180, y: 180 });
  const opposite = { x: SECTOR.width - 2, y: SECTOR.height - 2 };
  expect(screenPosition(opposite, pilot(sim).transform)).toEqual({
    x: WIDTH / 2 - 4,
    y: HEIGHT / 2 - 4
  });
  world.create({
    bullet: { hostile: true, ttl: 1000 },
    collider: { radius: 5 },
    transform: { ...opposite, rotation: 0 },
    velocity: { spin: 0, x: 0, y: 0 }
  });
  world.flush();
  sim.frame();
  expect(sim.snapshot().lives).toBe(2);
  world.db.close();
});

test('the outpost wakes on approach, spawns its own mine and provides a local respawn', async () => {
  const sim = await sector();
  const { world } = sim;
  const [a, b] = getCastles(world);
  expect(sim.snapshot().castles!.map(c => [c.x, c.y, c.variant])).toEqual([
    [CASTLE.x, CASTLE.y, 1],
    [OUTPOST.x, OUTPOST.y, 2]
  ]);
  expect(world.query({ with: ['patrol'] })!.patrol.castle).toBe(b!.id);
  for (let i = 0; i < 70; i++) {
    sim.frame();
  }
  expect(world.queryAll({ with: ['mine'] }).map(m => m.mine.castle)).toEqual([
    a!.id
  ]);
  const move = pilot(sim);
  move.transform.x = OUTPOST.x - 350;
  move.transform.y = OUTPOST.y;
  world.flush();
  sim.frame();
  const mines = world.queryAll({ with: ['mine', 'transform'] });
  expect(mines.map(m => m.mine.castle)).toEqual([a!.id, b!.id]);
  expect(mines[1]!.transform).toMatchObject(OUTPOST);
  const player = pilot(sim);
  player.transform.x = OUTPOST.x;
  world.flush();
  sim.frame();
  const state = sim.snapshot();
  expect(state.lives).toBe(2);
  expect(state.respawn).toEqual({ x: OUTPOST.x - 350, y: OUTPOST.y });
  while (world.time < state.time + RESPAWN_MS) {
    sim.frame();
  }
  expect(pilot(sim).transform).toMatchObject(state.respawn!);
  expect(sim.snapshot().invulnerable).toBe(true);
  world.db.close();
});

test('either core can fall first without cancelling the other castle’s repairs or stopping flight', async () => {
  for (const first of [0, 1]) {
    const sim = await sector();
    const { world } = sim;
    const cores = getCastles(world);
    const doomed = cores[first]!;
    const other = cores[1 - first]!;
    const survivor = { x: other.transform.x, y: other.transform.y };
    for (const core of cores) {
      const ring = world.query({
        where: [
          ['ring', 'castle', core.id],
          ['ring', 'index', 0]
        ],
        with: ['ring', 'transform', 'velocity']
      })!;
      ring.transform.rotation = 0;
      ring.velocity.spin = 0;
      shoot(sim, {
        x: core.transform.x + RINGS[0]!.radius,
        y: core.transform.y
      });
    }
    world.flush();
    sim.frame();
    expect(world.queryAll({ with: ['event'] })).toHaveLength(2);
    pilot(sim).velocity.x = 50;
    shoot(sim, doomed.transform);
    world.flush();
    sim.frame();
    const after = sim.snapshot();
    expect(after.wave).toBe(1);
    expect(after.explosionAt).toBeUndefined();
    expect(after.castles!.find(c => c.explosionAt !== undefined)?.variant).toBe(
      first + 1
    );
    expect(after.score).toBe(first === 0 ? 500 : 600);
    expect(after.velocity?.x).toBe(50);
    expect(world.queryAll({ with: ['ring'] }).map(r => r.ring.castle)).toEqual([
      other.id,
      other.id,
      other.id
    ]);
    expect(world.queryAll({ with: ['shieldPlate'] })).toHaveLength(42);
    expect(world.queryAll({ with: ['patrol'] })).toHaveLength(
      first === 0 ? 1 : 0
    );
    expect(
      world
        .queryAll({ with: ['event'] })
        .map(e => e.event.type)
        .sort()
    ).toEqual(['blast:end', 'shield:repair']);
    const ship = pilot(sim);
    ship.velocity.x = 0;
    ship.transform.x = LAUNCH.x;
    world.flush();
    for (let i = 0; i < 250; i++) {
      sim.frame();
    }
    expect(sim.snapshot().castles).toHaveLength(1);
    const plate = sim.snapshot().castles![0]!.rings[0]!.plates[0]!;
    expect(plate.hp).toBe(plate.max);
    shoot(sim, survivor);
    world.flush();
    sim.frame();
    const end = sim.snapshot();
    expect(end.explosionAt).toBe(end.time);
    expect(end.score).toBe(1100);
    expect(world.queryAll({ with: ['castle'] })).toHaveLength(0);
    for (let i = 0; i < 92; i++) {
      sim.frame();
    }
    const next = sim.snapshot();
    expect(next.wave).toBe(2);
    expect(next.castles!.map(c => c.variant)).toEqual([2, 3]);
    expect(next.score).toBe(1100);
    world.db.close();
  }
});
