import {
  AdditiveBlending,
  BufferGeometry,
  Color,
  Float32BufferAttribute,
  Group,
  LineBasicMaterial,
  LineSegments
} from 'three';

import { HEIGHT, WIDTH, forEachWrappedPosition } from '../sim/arena';
import { FLIGHT_MS, LAUNCH_SPEED, TAU } from '../sim/castle';

type Point = [number, number, number];

// The nose points along -Z. Give the swept wings some depth and a pair
// of recessed engine ports so the ship has a silhouette from behind.
const createHull = () => {
  const positions: number[] = [];
  const colors: number[] = [];
  const stroke = (color: number, ...points: Point[]) => {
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
  return new LineSegments(
    geometry,
    new LineBasicMaterial({
      blending: AdditiveBlending,
      depthWrite: false,
      transparent: true,
      vertexColors: true
    })
  );
};

export const createShip = (cameraHeight: number, playHeight: number) => {
  const model = new Group();
  const hull = createHull();
  // Reuse the same geometry on both sides of a wrap, including corners.
  const copies = [hull, hull.clone(), hull.clone(), hull.clone()];
  model.add(...copies);
  model.visible = false;

  const update = (
    x: number,
    y: number,
    heading: number,
    untilLaunch: number
  ) => {
    model.visible = untilLaunch <= FLIGHT_MS;
    if (!model.visible) {
      return;
    }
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
      copy.rotation.set(pitch, -heading - Math.PI / 2, 0, 'YXZ');
      copy.scale.setScalar(scale);
    };
    if (untilLaunch > 0) {
      const approach = HEIGHT / 2 + 20 - (LAUNCH_SPEED * FLIGHT_MS) / 1000;
      place(x, y + approach * t * t);
    } else {
      forEachWrappedPosition(x, y, 22, place);
    }
    copies.forEach((copy, i) => {
      copy.visible = i < count;
    });
  };
  return { model, update };
};
