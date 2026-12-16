import {
  AdditiveBlending,
  BufferGeometry,
  Color,
  Float32BufferAttribute,
  Group,
  LineBasicMaterial,
  LineSegments,
  MathUtils,
  Vector3
} from 'three';

import { HEIGHT, WIDTH, forEachWrappedPosition } from '../sim/arena';
import { FLIGHT_MS, LAUNCH, LAUNCH_SPEED, TAU } from '../sim/castle';
import { createRng } from '../sim/rng';
import { BREAKUP_MS, REBUILD_MS, type Snapshot } from '../sim/sim';
import { drawProtection, type Vectors } from './vectors';

type Point = [number, number, number];
const MAX_BANK = MathUtils.degToRad(40);

// The nose points along -Z. Give the swept wings some depth and a pair
// of recessed engine ports so the ship has a silhouette from behind.
const createHull = () => {
  const positions: number[] = [];
  const starts: number[] = [];
  const colors: number[] = [];
  const stroke = (color: number, ...points: Point[]) => {
    starts.push(positions.length / 3);
    const rgb = new Color(color);
    for (let i = 1; i < points.length; i++) {
      positions.push(...points[i - 1]!, ...points[i]!);
      colors.push(rgb.r, rgb.g, rgb.b, rgb.r, rgb.g, rgb.b);
    }
  };
  const nose: Point = [0, 0, -21];
  const ridge: Point = [0, 4, -2];
  const keel: Point = [0, -3, 6];
  const canopy: Point = [0, 5, 4];
  stroke(0xff_ff_ff, nose, ridge, canopy);
  for (const side of [-1, 1]) {
    const tip: Point = [side * 15, 1, 14];
    const shoulder: Point = [side * 6, 1.7, 8];
    const base: Point = [side * 5, -2, 8];
    stroke(0xcf_ff_ff, nose, tip, shoulder, canopy);
    stroke(0x35_ea_ff, ridge, tip, base, keel, nose);
    stroke(0x37_9a_ff, shoulder, base);
    for (const r of [1.3, 2.1]) {
      const rim: Point[] = [];
      for (let i = 0; i <= 8; i++) {
        const a = (i * TAU) / 8;
        rim.push([side * 3 + r * Math.cos(a), r * Math.sin(a), 9]);
      }
      stroke(r < 2 ? 0xdf_ff_ff : 0x24_bc_ff, ...rim);
    }
  }
  const geometry = new BufferGeometry();
  geometry.setAttribute('position', new Float32BufferAttribute(positions, 3));
  geometry.setAttribute('color', new Float32BufferAttribute(colors, 3));
  const hull = new LineSegments(
    geometry,
    new LineBasicMaterial({
      blending: AdditiveBlending,
      depthWrite: false,
      transparent: true,
      vertexColors: true
    })
  );

  // One fragment per continuous stroke. Keep the vertices in a single
  // buffer so each wrapped copy shares exactly the same breakup.
  const random = createRng(254);
  const vertices = geometry.getAttribute('position');
  const original = vertices.clone();
  const point = new Vector3();
  const pieces = starts.map((start, i) => {
    const end = starts[i + 1] ?? vertices.count;
    const centre = new Vector3();
    for (let j = start; j < end; j++) {
      centre.add(point.fromBufferAttribute(original, j));
    }
    centre.divideScalar(end - start);
    const angle = ((i + random() * 0.5) * TAU) / starts.length;
    const velocity = new Vector3(
      Math.cos(angle),
      random() * 0.45 - 0.22,
      Math.sin(angle)
    ).multiplyScalar(85 + random() * 95);
    const axis = new Vector3(
      random() - 0.5,
      random() - 0.5,
      random() - 0.5
    ).normalize();
    return { axis, centre, end, spin: (random() - 0.5) * 18, start, velocity };
  });
  let spread = 0;
  const scatter = (amount: number) => {
    if (amount === spread) {
      return;
    }
    spread = amount;
    if (!amount) {
      vertices.array.set(original.array);
      vertices.needsUpdate = true;
      hull.material.opacity = 1;
      return;
    }
    for (const { axis, centre, end, spin, start, velocity } of pieces) {
      for (let i = start; i < end; i++) {
        point
          .fromBufferAttribute(original, i)
          .sub(centre)
          .applyAxisAngle(axis, spin * amount)
          .add(centre)
          .addScaledVector(velocity, amount);
        vertices.setXYZ(i, point.x, point.y, point.z);
      }
    }
    vertices.needsUpdate = true;
    hull.material.opacity = 1 - amount ** 3;
  };
  hull.frustumCulled = false;
  return { hull, scatter };
};

export const createShip = (cameraHeight: number, playHeight: number) => {
  const model = new Group();
  const { hull, scatter } = createHull();
  // Reuse the same geometry on both sides of a wrap, including corners.
  const copies = [hull, hull.clone(), hull.clone(), hull.clone()];
  model.add(...copies);
  model.visible = false;

  let bank = 0;
  let lastHeading = 0;
  let lastTime: number | undefined;
  const placeHull = (
    x: number,
    y: number,
    heading: number,
    untilLaunch: number,
    spread = 0,
    visit = forEachWrappedPosition
  ) => {
    model.visible = untilLaunch <= FLIGHT_MS;
    if (!model.visible) {
      return;
    }
    scatter(spread);
    const t = untilLaunch / FLIGHT_MS;
    // Start looking along the fuselage. Keep pitching through the last
    // part of the descent, reaching level exactly as control begins.
    const pitch = (-Math.PI / 2) * Math.sin((t * Math.PI) / 2);
    // Apply perspective to the incoming ship alone. The extra screen
    // displacement vanishes at launch, leaving the ship's actual velocity.
    const scale = 1 + 6.5 * t * t;
    const altitude = cameraHeight - (cameraHeight - playHeight) / scale;
    let count = 0;
    const place = (px: number, py: number) => {
      const copy = copies[count++]!;
      copy.position.set(px - WIDTH / 2, altitude, py - HEIGHT / 2);
      // Roll around the local fuselage so the nose stays on the firing line.
      copy.rotation.set(pitch, -heading - Math.PI / 2, bank, 'YXZ');
      copy.scale.setScalar(scale);
    };
    if (untilLaunch > 0) {
      const approach = HEIGHT / 2 + 20 - (LAUNCH_SPEED * FLIGHT_MS) / 1000;
      place(x, y + approach * t * t);
    } else {
      visit(x, y, 22 + 185 * spread, place);
    }
    copies.forEach((copy, i) => {
      copy.visible = i < count;
    });
  };
  const update = (
    x: number,
    y: number,
    heading: number,
    untilLaunch: number,
    now: number
  ) => {
    if (untilLaunch > 0 || lastTime === undefined || now < lastTime) {
      bank = 0;
    } else if (now > lastTime) {
      // Heading increases clockwise. Drop the inside wing, then ease
      // back to level a little more slowly when the turn stops.
      const turn = Math.sign(heading - lastHeading);
      bank = MathUtils.damp(
        bank,
        -turn * MAX_BANK,
        turn ? 11 : 8,
        (now - lastTime) / 1000
      );
    }
    lastTime = now;
    lastHeading = heading;
    placeHull(x, y, heading, untilLaunch);
    return bank;
  };
  const wreck = (
    state: NonNullable<Snapshot['wreck']>,
    age: number,
    rebuilding: boolean,
    vectors: Vectors,
    home = LAUNCH
  ) => {
    model.visible = false;
    lastTime = undefined;
    if (age < BREAKUP_MS) {
      const progress = age / BREAKUP_MS;
      placeHull(
        state.x,
        state.y,
        state.rotation,
        0,
        1 - (1 - progress) ** 2,
        vectors.visit
      );
      return;
    }
    if (!rebuilding) {
      return;
    }
    const remaining = Math.max(0, 1 - (age - BREAKUP_MS) / REBUILD_MS);
    const spread = remaining ** 2;
    bank = 0;
    placeHull(home.x, home.y, 0, 0, spread, vectors.visit);
    // Draw the new hull together inside the contracting protection ring.
    drawProtection(
      vectors,
      home.x - WIDTH / 2,
      home.y - HEIGHT / 2,
      (state.time + age) / 500 - 2 * remaining,
      27 + 175 * spread,
      1 - remaining
    );
  };
  return { model, update, wreck };
};
