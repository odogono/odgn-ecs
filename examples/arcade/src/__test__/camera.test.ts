import { expect, test } from 'bun:test';
import { Vector3, type LineSegments } from 'three';

import { createCamera } from '../browser/camera';
import { createKeep } from '../browser/keep';
import { follow, screenPosition } from '../browser/sector';
import { createShip } from '../browser/ship';
import { createVectors } from '../browser/vectors';
import { SECTOR, displacement } from '../sim/arena';
import { CASTLE, FLIGHT_MS, LAUNCH, outerRadius } from '../sim/castle';
import { BREAKUP_MS, HEIGHT, RESPAWN_MS, WIDTH } from '../sim/sim';

test('the top of the castle projects above its base throughout the tilt', () => {
  const camera = createCamera();
  camera.updateMatrixWorld();
  const keep = createKeep();
  for (const time of [0, 2, 7]) {
    keep.update(time);
    const top = keep.model.localToWorld(new Vector3(0, 36, 0)).project(camera);
    const base = keep.model
      .localToWorld(new Vector3(0, -36, 0))
      .project(camera);
    expect(top.y).toBeGreaterThan(base.y);
  }
});

test('the floor and play plane share the same top-down screen bounds', () => {
  const camera = createCamera();
  camera.updateMatrixWorld();

  for (const height of [-60, 0]) {
    for (const x of [-1, 1]) {
      for (const y of [-1, 1]) {
        const point = new Vector3((x * WIDTH) / 2, height, (y * HEIGHT) / 2);
        const projected = point.project(camera);
        expect(projected.x).toBeCloseTo(x);
        expect(projected.y).toBeCloseTo(-y);
        expect(Math.abs(projected.z)).toBeLessThan(1);
      }
    }
  }
});

test('the incoming ship pitches from a rear view to screen up as it descends', () => {
  const camera = createCamera();
  const height = 110;
  const ship = createShip(camera.position.y, height);
  const model = ship.model.children[0]!;
  const update = (remaining: number) =>
    ship.update(
      LAUNCH.x,
      LAUNCH.y,
      -Math.PI / 2,
      remaining,
      FLIGHT_MS - remaining
    );
  const { x, y } = LAUNCH;
  update(FLIGHT_MS + 1);
  expect(ship.model.visible).toBe(false);
  update(FLIGHT_MS);
  expect(ship.model.visible).toBe(true);
  expect(model.position.y).toBeGreaterThan(height);
  expect(model.scale.x).toBeGreaterThan(1);
  const nose = () => new Vector3(0, 0, -1).applyQuaternion(model.quaternion);
  expect(nose().y).toBeCloseTo(-1);
  expect(nose().z).toBeCloseTo(0);
  let previous = model.position.z;
  let pitch = nose().z;
  for (const remaining of [0.75, 0.5, 0.25]) {
    update(FLIGHT_MS * remaining);
    expect(model.position.x).toBeCloseTo(x - WIDTH / 2);
    expect(model.position.z).toBeLessThan(previous);
    expect(nose().z).toBeLessThan(pitch);
    expect(nose().y).toBeLessThan(0);
    previous = model.position.z;
    pitch = nose().z;
  }
  // Still well above the plane with a quarter of the flight remaining.
  expect(nose().y).toBeLessThan(-0.45);
  update(0.01);
  expect(nose().z).toBeCloseTo(-1);
  expect(model.scale.x).toBeCloseTo(1);
  expect(model.position.x).toBeCloseTo(x - WIDTH / 2);
  expect(model.position.y).toBeCloseTo(height);
  expect(model.position.z).toBeCloseTo(y - HEIGHT / 2);
  expect(model.quaternion.w).toBeCloseTo(1);
  update(0);
  expect(ship.model.visible).toBe(true);
  expect(model.visible).toBe(true);
  expect(nose().z).toBeCloseTo(-1);
});

test('the playable hull follows the heading and straddles wrapped corners', () => {
  const ship = createShip(createCamera().position.y, 110);
  const model = ship.model.children[0]!;
  const nose = () => new Vector3(0, 0, -1).applyQuaternion(model.quaternion);
  const { x, y } = LAUNCH;
  ship.update(x, y, 0, 0, 0);
  expect(nose().x).toBeCloseTo(1);
  ship.update(2, 2, Math.PI / 2, 0, 400);
  expect(nose().z).toBeCloseTo(1);
  const visible = ship.model.children.filter(copy => copy.visible);
  expect(visible).toHaveLength(4);
  for (const copy of visible) {
    expect(copy.quaternion.equals(model.quaternion)).toBe(true);
  }
  const corners = visible.map(copy => [
    copy.position.x - model.position.x,
    copy.position.z - model.position.z
  ]);
  expect(corners).toEqual([
    [0, 0],
    [WIDTH, 0],
    [0, HEIGHT],
    [WIDTH, HEIGHT]
  ]);
  ship.update(x, y, Math.PI, 0, 800);
  expect(nose().x).toBeCloseTo(-1);
  expect(ship.model.children.filter(copy => copy.visible)).toHaveLength(1);
});

test('the inside wing dips smoothly without deflecting the nose, then levels out', () => {
  const ship = createShip(1000, 110);
  const hull = ship.model.children[0]!;
  const rightWing = (heading: number, time: number) => {
    ship.update(LAUNCH.x, LAUNCH.y, heading, 0, time);
    const nose = new Vector3(0, 0, -1).applyQuaternion(hull.quaternion);
    expect(nose.x).toBeCloseTo(Math.cos(heading));
    expect(nose.z).toBeCloseTo(Math.sin(heading));
    return new Vector3(1, 0, 0).applyQuaternion(hull.quaternion).y;
  };
  expect(rightWing(0, 0)).toBeCloseTo(0);
  const start = rightWing(0.08, 20);
  expect(start).toBeLessThan(0);
  const right = rightWing(1.2, 300);
  expect(right).toBeLessThan(start);
  expect(rightWing(1.12, 320)).toBeLessThan(0);
  const left = rightWing(0, 600);
  expect(left).toBeGreaterThan(0);
  const relaxing = rightWing(0, 700);
  expect(relaxing).toBeGreaterThan(0);
  expect(relaxing).toBeLessThan(left);
  expect(rightWing(0, 1600)).toBeCloseTo(0);
});

test('the actual hull breaks apart across corners and reassembles at the launch point', () => {
  const ship = createShip(1000, 110);
  const effects = createVectors(32, 110);
  const hull = ship.model.children[0] as LineSegments;
  expect(hull.isLineSegments).toBe(true);
  const vertices = hull.geometry.getAttribute('position');
  const original = Array.from(vertices.array);
  const state = { rotation: 0, time: 1600, x: 3, y: 3 };
  ship.update(3, 3, -1, 0, 1350);
  ship.update(3, 3, 0, 0, 1600);
  const impactBank = hull.rotation.z;
  expect(impactBank).toBeLessThan(0);
  ship.wreck(state, BREAKUP_MS / 3, true, effects);
  expect(hull.rotation.z).toBe(impactBank);
  expect(ship.model.children.filter(copy => copy.visible)).toHaveLength(4);
  expect(Array.from(vertices.array)).not.toEqual(original);
  expect(effects.model.count).toBe(0);
  ship.wreck(state, BREAKUP_MS + 150, false, effects);
  expect(ship.model.visible).toBe(false);
  ship.wreck(state, BREAKUP_MS + 150, true, effects);
  expect(hull.rotation.z).toBe(0);
  expect(ship.model.visible).toBe(true);
  expect(effects.model.count).toBe(16);
  expect(hull.position.x).toBeCloseTo(LAUNCH.x - WIDTH / 2);
  expect(hull.position.z).toBeCloseTo(LAUNCH.y - HEIGHT / 2);
  ship.wreck(state, RESPAWN_MS, true, effects);
  expect(Array.from(vertices.array)).toEqual(original);
  ship.update(LAUNCH.x, LAUNCH.y, 0, 0, state.time + RESPAWN_MS);
  expect(hull.rotation.z).toBe(0);
  expect(Array.from(vertices.array)).toEqual(original);
});

const sectorFrame = {
  castles: [
    { ...CASTLE, id: 1, rings: [], role: 'standard' as const, variant: 1 }
  ],
  explosionAt: null,
  launchAt: 1000,
  lives: 2,
  respawn: LAUNCH,
  velocity: { x: 0, y: 0 },
  wreck: undefined
};

test('sector framing reveals the far ring while the ship drifts away and turns', () => {
  const pilot = { ...CASTLE, rotation: -Math.PI / 2, y: CASTLE.y + 350 };
  const frame = { ...sectorFrame, velocity: { x: 0, y: 480 } };
  const { focus, radar } = follow(pilot, frame, 2000);
  expect(screenPosition(CASTLE, focus).y).toBeGreaterThan(
    outerRadius('standard')
  );
  expect(screenPosition(pilot, focus).y).toBeLessThanOrEqual((2 * HEIGHT) / 3);
  expect(radar).toEqual(pilot);
  expect(follow({ ...pilot, rotation: 0 }, frame, 2000).focus).toEqual(focus);
  const far = { ...pilot, y: CASTLE.y + SECTOR.range };
  expect(follow(far, frame, 2000).focus.y).toBeCloseTo(far.y + 480 * 0.16);
});

test('aim between satellites favours either side without snapping at the midpoint', () => {
  const frame = {
    ...sectorFrame,
    castles: [-435, 435].map((dy, id) => ({
      ...sectorFrame.castles[0]!,
      id,
      role: 'satellite' as const,
      y: CASTLE.y + dy
    }))
  };
  const look = (rotation: number, y = CASTLE.y) =>
    follow({ ...CASTLE, rotation, y }, frame, 2000).focus.y;
  expect(look(-Math.PI / 2)).toBeLessThan(CASTLE.y);
  expect(look(Math.PI / 2)).toBeGreaterThan(CASTLE.y);
  expect(look(0)).toBeCloseTo(CASTLE.y);
  expect(look(0, CASTLE.y + 1) - look(0, CASTLE.y - 1)).toBeCloseTo(2);
});

test('the view takes the short path across a seam and releases a destroyed core gradually', () => {
  const pilot = { ...CASTLE, rotation: Math.PI / 2, y: SECTOR.height - 50 };
  const blast = { ...sectorFrame.castles[0]!, explosionAt: 2000 };
  const frame = { ...sectorFrame, castles: [blast] };
  const offset = (time: number) =>
    displacement(pilot, follow(pilot, frame, time).focus, SECTOR).y;
  expect(offset(2000)).toBeGreaterThan(0);
  expect(offset(2750)).toBeGreaterThan(0);
  expect(offset(2750)).toBeLessThan(offset(2000));
  expect(offset(3200)).toBeCloseTo(0);
});

test('camera eases in after launch and lands on the rebuilt ship’s framing', () => {
  const pilot = { ...LAUNCH, rotation: 0 };
  const at = (time: number) => follow(pilot, sectorFrame, time).focus;
  expect(at(999)).toEqual(LAUNCH);
  expect(at(1000)).toEqual(LAUNCH);
  expect(at(1300).x).toBeGreaterThan(LAUNCH.x);
  expect(at(1300).x).toBeLessThan(at(1600).x);
  const wreck = { ...pilot, time: 2000, x: SECTOR.width - 100 };
  const frame = { ...sectorFrame, wreck };
  const rebuilt = follow(wreck, frame, wreck.time + BREAKUP_MS);
  expect(rebuilt.focus).toEqual(at(4000));
  expect(rebuilt.radar).toEqual(LAUNCH);
});
