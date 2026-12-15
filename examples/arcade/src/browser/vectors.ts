import {
  AdditiveBlending,
  Color,
  DynamicDrawUsage,
  InstancedMesh,
  Matrix4,
  MeshBasicMaterial,
  PlaneGeometry,
  SRGBColorSpace
} from 'three';

import { HEIGHT, WIDTH, forEachWrappedPosition } from '../sim/arena';

export const SPECTRUM = [
  0xff_22_88, 0xff_68_2a, 0xff_ed_54, 0x45_ff_92, 0x13_ea_ff, 0x67_70_ff,
  0xce_42_ff
];

// One draw call for a whole layer of variable-width strokes. Coordinates
// are relative to the centre of the playfield, with +y down the screen.
export const createVectors = (capacity: number, height: number) => {
  const model = new InstancedMesh(
    new PlaneGeometry(1, 1),
    new MeshBasicMaterial({
      blending: AdditiveBlending,
      depthWrite: false,
      transparent: true
    }),
    capacity
  );
  model.frustumCulled = false;
  model.count = 0;
  model.position.y = height;
  model.instanceMatrix.setUsage(DynamicDrawUsage);
  const matrix = new Matrix4();
  const tint = new Color();
  const line = (
    x: number,
    y: number,
    endX: number,
    endY: number,
    color: Color | number,
    width = 2,
    brightness = 1
  ) => {
    const dx = endX - x;
    const dy = endY - y;
    const length = Math.sqrt(dx * dx + dy * dy);
    if (!length || model.count >= capacity) {
      return;
    }
    const k = width / length;
    // Local X spans the line, local Y spans its width.
    matrix.set(
      dx,
      dy * k,
      0,
      x + dx / 2,
      0,
      0,
      1,
      0,
      dy,
      -dx * k,
      0,
      y + dy / 2,
      0,
      0,
      0,
      1
    );
    model.setMatrixAt(model.count, matrix);
    model.setColorAt(model.count++, tint.set(color).multiplyScalar(brightness));
  };
  const finish = () => {
    for (const attr of [model.instanceMatrix, model.instanceColor]) {
      if (attr && model.count) {
        attr.addUpdateRange(0, model.count * attr.itemSize);
        attr.needsUpdate = true;
      }
    }
  };
  return { finish, line, model };
};
export type Vectors = ReturnType<typeof createVectors>;

export const hue = (color: Color, degrees: number, lightness: number) =>
  color.setHSL(degrees / 360, 1, lightness, SRGBColorSpace);

export const drawShip = (
  vectors: Vectors,
  x: number,
  y: number,
  angle: number,
  time: number,
  thrust: boolean
) => {
  const dx = Math.cos(angle),
    dy = Math.sin(angle);
  const tail = 67;
  forEachWrappedPosition(x, y, thrust ? tail + 10 : 23, (px, py) => {
    const cx = px - WIDTH / 2,
      cy = py - HEIGHT / 2;
    const stroke = (
      a: number,
      b: number,
      u: number,
      v: number,
      color: number,
      width: number
    ) =>
      vectors.line(
        cx + a * dx - b * dy,
        cy + a * dy + b * dx,
        cx + u * dx - v * dy,
        cy + u * dy + v * dx,
        color,
        width
      );
    for (const side of [-1, 1]) {
      stroke(21, 0, -14, side * 15, 0xdf_ff_ff, 2.6);
      stroke(-14, side * 15, -6, 0, 0xb0_ff_ff, 2.6);
      stroke(-14, side * 15, 4, 0, 0x35_ea_ff, 1.8);
    }
    stroke(21, 0, -6, 0, 0xff_ff_ff, 2);
    if (!thrust) {
      return;
    }
    SPECTRUM.forEach((color, i) => {
      let a = -8,
        b = (i - 3) * 1.6;
      const length =
        tail * (0.87 + 0.13 * Math.sin(30 * time + i) - 0.08 * Math.abs(i - 3));
      for (let j = 1; j <= 6; j++) {
        const u = -8 - (length * j) / 6;
        const v =
          (i - 3) * (1.6 + j * 0.16) + Math.sin(12 * time - j) * j * 0.47;
        stroke(a, b, u, v, color, 2.3 - 0.18 * j);
        a = u;
        b = v;
      }
    });
  });
};

export const drawBullet = (
  vectors: Vectors,
  x: number,
  y: number,
  angle: number
) => {
  const dx = Math.cos(angle),
    dy = Math.sin(angle);
  forEachWrappedPosition(x, y, 24, (px, py) => {
    const cx = px - WIDTH / 2,
      cy = py - HEIGHT / 2;
    vectors.line(cx, cy, cx - 22 * dx, cy - 22 * dy, 0xff_55_09, 3.5);
    vectors.line(
      cx + 3 * dx,
      cy + 3 * dy,
      cx - 11 * dx,
      cy - 11 * dy,
      0xff_ec_7d,
      5
    );
  });
};
