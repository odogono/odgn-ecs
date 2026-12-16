import { expect, test } from 'bun:test';

import { connections, linkOrigin } from '../browser/links';
import { screenPosition } from '../browser/sector';
import { HEIGHT, SECTOR, WIDTH, type Position } from '../sim/arena';
import {
  CASTLE,
  CORE_SHIELD_MS,
  LAUNCH,
  OUTPOST,
  RINGS,
  getCastles
} from '../sim/castle';
import { FRAME_MS, RESPAWN_MS, type Sim } from '../sim/sim';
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
  await world.close();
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
  await world.close();
});

test('a shot that destroys the respawn castle redirects the rebuild to a survivor', async () => {
  const sim = await sector();
  const { world } = sim;
  const player = pilot(sim);
  Object.assign(player.transform, OUTPOST);
  // A shot is still travelling through the gap when the ship hits the core.
  world.create({
    bullet: { ttl: 1000 },
    collider: { radius: 2 },
    transform: { rotation: 0, x: OUTPOST.x - 92, y: OUTPOST.y },
    velocity: { spin: 0, x: 100, y: 0 }
  });
  world.flush();
  sim.frame();
  const lostAt = world.time;
  expect(sim.snapshot().respawn).toEqual({ x: OUTPOST.x - 350, y: OUTPOST.y });
  for (let i = 0; i < 20; i++) {
    sim.frame();
  }
  expect(sim.snapshot().wreck).toBeDefined();
  expect(sim.snapshot().respawn).toEqual(LAUNCH);
  while (world.time < lostAt + RESPAWN_MS) {
    sim.frame();
  }
  expect(pilot(sim).transform).toMatchObject(LAUNCH);
  expect(sim.snapshot().invulnerable).toBe(true);
  await world.close();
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
    expect(next.castles!.map(c => c.variant)).toEqual([2, 3, 4]);
    expect(world.queryAll({ with: ['powerLink'] })).toHaveLength(2);
    expect(next.score).toBe(1100);
    await world.close();
  }
});

const linked = async () => {
  const sim = await createBattle({
    linkedPractice: true,
    scenario: 'sector',
    seed: 1
  });
  const castles = sim.snapshot().castles!;
  const fortress = castles.find(c => c.role === 'fortress')!;
  const repair = castles.find(c => c.feed?.kind === 'repair')!;
  const mines = castles.find(c => c.feed?.kind === 'mines')!;
  return { fortress, mines, repair, sim, world: sim.world };
};

test('cutting the repair link cancels pending repairs but leaves mine power intact', async () => {
  const { fortress, mines, repair, sim, world } = await linked();
  expect(repair.feed?.target).toBe(fortress.id);
  expect(mines.feed?.target).toBe(fortress.id);
  expect([fortress, repair, mines].map(c => c.rings.length)).toEqual([3, 2, 2]);
  const ring = world.query({
    where: [
      ['ring', 'castle', fortress.id],
      ['ring', 'index', 0]
    ],
    with: ['ring', 'transform', 'velocity']
  })!;
  ring.transform.rotation = 0;
  ring.velocity.spin = 0;
  const pos = { x: fortress.x + RINGS[0]!.radius, y: fortress.y };
  const plate = () =>
    sim.snapshot().castles!.find(c => c.id === fortress.id)!.rings[0]!
      .plates[0]!;
  shoot(sim, pos);
  world.flush();
  sim.frame();
  expect(plate().repairAt - world.time).toBeCloseTo(750);
  for (let i = 0; i < 47; i++) {
    sim.frame();
  }
  expect(plate().hp).toBe(plate().max);
  shoot(sim, pos);
  world.flush();
  sim.frame();
  const deadline = plate().repairAt;
  while (world.time + FRAME_MS < deadline) {
    sim.frame();
  }
  shoot(sim, repair);
  world.flush();
  sim.frame();
  expect(plate().hp).toBe(plate().max - 1);
  expect(plate().repairAt).toBe(0);
  expect(
    world.queryAll({
      where: [['event', 'type', 'shield:repair']],
      with: ['event']
    })
  ).toHaveLength(0);
  expect(
    world.queryAll({ with: ['powerLink'] }).map(e => e.powerLink.kind)
  ).toEqual(['mines']);
  expect(world.query({ with: ['mine'] })!.mine.castle).toBe(fortress.id);
  shoot(sim, pos);
  world.flush();
  sim.frame();
  expect(plate().repairAt).toBe(0);
  expect(plate().hp).toBe(plate().max - 2);
  await world.close();
});

test('the mine satellite prevents new fortress launches even on a launch Frame', async () => {
  const { fortress, mines, repair, sim, world } = await linked();
  const core = () => getCastles(world).find(c => c.id === fortress.id)!;
  core().mineSpawner.nextAt = world.time;
  world.flush();
  sim.frame();
  const first = world.query({ with: ['mine'] })!;
  expect(first.mine.castle).toBe(fortress.id);
  core().mineSpawner.nextAt = world.time;
  shoot(sim, mines);
  world.flush();
  sim.frame();
  expect(core().health.current).toBe(2);
  expect(core().mineSpawner.limit).toBe(0);
  expect(world.queryAll({ with: ['mine'] }).map(m => m.id)).toEqual([first.id]);
  expect(
    world.queryAll({ with: ['powerLink'] }).map(e => e.powerLink.kind)
  ).toEqual(['repair']);
  shoot(sim, repair);
  world.flush();
  sim.frame();
  expect(world.queryAll({ with: ['powerLink'] })).toHaveLength(0);
  expect(sim.snapshot().explosionAt).toBeUndefined();
  expect(core().health.current).toBe(1);
  expect(sim.snapshot().castles!.filter(c => !c.explosionAt)).toHaveLength(1);
  shoot(sim, fortress);
  world.flush();
  sim.frame();
  expect(sim.snapshot().explosionAt).toBe(world.time);
  for (let i = 0; i < 92; i++) {
    sim.frame();
  }
  expect(sim.snapshot().wave).toBe(3);
  expect(sim.snapshot().castles!.map(c => c.role)).toEqual([
    'standard',
    'standard'
  ]);
  expect(world.queryAll({ with: ['explosion'] })).toHaveLength(0);
  await world.close();
});

test('destroying the fortress first releases both satellites and their two-ring mines still home', async () => {
  const { fortress, mines, repair, sim, world } = await linked();
  const armour = () =>
    sim.snapshot().castles!.find(c => c.id === fortress.id)!.armour!;
  expect(fortress.armour?.hp).toBe(3);
  for (const hp of [2, 1]) {
    // Both bolts of a twin shot can reach the core in the same Frame.
    shoot(sim, fortress);
    shoot(sim, fortress);
    world.flush();
    sim.frame();
    const deadline = world.time + CORE_SHIELD_MS;
    expect(armour()).toEqual({ hp, shieldUntil: deadline });
    expect(sim.snapshot().score).toBe(0);
    shoot(sim, fortress);
    world.flush();
    sim.frame();
    expect(armour()).toEqual({ hp, shieldUntil: deadline });
    while (world.time < deadline) {
      sim.frame();
    }
  }
  shoot(sim, fortress);
  world.flush();
  sim.frame();
  expect(sim.snapshot().score).toBe(1200);
  expect(world.queryAll({ with: ['powerLink'] })).toHaveLength(0);
  expect(sim.snapshot().castles!.every(c => !c.feed)).toBe(true);
  const ship = pilot(sim);
  ship.transform.x = repair.x - 350;
  ship.transform.y = repair.y;
  world.flush();
  for (let i = 0; i < 245; i++) {
    sim.frame();
  }
  const chaser = world.query({ with: ['mine'] })!;
  expect(chaser.mine.castle).toBe(repair.id);
  expect(chaser.mine.level).toBe(2);
  expect(chaser.mine.homing).toBe(true);
  shoot(sim, mines);
  shoot(sim, repair);
  world.flush();
  sim.frame();
  expect(sim.snapshot().explosionAt).toBe(world.time);
  expect(world.queryAll({ with: ['castle'] })).toHaveLength(0);
  await world.close();
});

test('energy streams cross the nearest seams and stay aligned at both ends', async () => {
  const { sim, world } = await linked();
  const links = connections(sim.snapshot().castles!);
  expect(links).toHaveLength(2);
  for (const link of links) {
    const { delta, source, target } = link;
    expect(delta.x).toBeGreaterThan(0);
    expect(Math.abs(delta.x)).toBeLessThan(SECTOR.width / 2);
    expect(Math.abs(delta.y)).toBeLessThan(SECTOR.height / 2);
    expect(linkOrigin(link, source)).toEqual({ x: 0, y: 0 });
    expect(linkOrigin(link, target)).toEqual({ x: -delta.x, y: -delta.y });
    const left = linkOrigin(link, { x: SECTOR.width - 1, y: 0 });
    const right = linkOrigin(link, { x: 1, y: 0 });
    expect(right.x - left.x).toBe(-2);
    expect(right.y).toBe(left.y);
  }
  await world.close();
});

test('both satellites and the unpowered fortress can be breached with ordinary shots', async () => {
  const { fortress, mines, repair, sim, world } = await linked();
  for (const target of [repair, mines, fortress]) {
    const ship = pilot(sim);
    ship.transform.x = target.x - 350;
    ship.transform.y = target.y;
    world.flush();
    const alive = () =>
      world.queryAll({ with: ['castle'] }).some(c => c.id === target.id);
    for (let i = 0; i < 650 && alive(); i++) {
      sim.frame({ fire: true, thrust: false, turn: 0 });
    }
    expect(alive()).toBe(false);
  }
  expect(sim.snapshot().explosionAt).toBe(world.time);
  await world.close();
});
