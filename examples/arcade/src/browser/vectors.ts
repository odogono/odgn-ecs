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
import { CORE_RADIUS, TAU } from '../sim/castle';
import type { Power } from '../sim/rewards';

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
  return { finish, line, model, visit: forEachWrappedPosition };
};
export type Vectors = ReturnType<typeof createVectors>;

export const hue = (color: Color, degrees: number, lightness: number) =>
  color.setHSL(degrees / 360, 1, lightness, SRGBColorSpace);

export const drawProtection = (
  vectors: Vectors,
  cx: number,
  cy: number,
  rotation: number,
  radius = 27,
  brightness = 1,
  color = 0x56_c7_ff
) => {
  for (let i = 0; i < 16; i++) {
    const a = rotation + (i * TAU) / 16;
    vectors.line(
      cx + radius * Math.cos(a),
      cy + radius * Math.sin(a),
      cx + radius * Math.cos(a + 0.24),
      cy + radius * Math.sin(a + 0.24),
      color,
      2,
      brightness
    );
  }
};

export const drawShipEffects = (
  vectors: Vectors,
  x: number,
  y: number,
  angle: number,
  time: number,
  thrust: boolean,
  invulnerable = false,
  bank = 0,
  shielded = false
) => {
  if (!thrust && !invulnerable && !shielded) {
    return;
  }
  const dx = Math.cos(angle),
    dy = Math.sin(angle);
  const tail = 67;
  // Match the projected width of the engine ports as the hull rolls.
  const spacing = 1.6 * Math.cos(bank);
  vectors.visit(x, y, thrust ? tail + 10 : 29, (px, py) => {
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
    if (shielded) {
      drawProtection(vectors, cx, cy, time * 3, 27, 1.3, POWER_COLORS.shield);
    } else if (invulnerable) {
      drawProtection(vectors, cx, cy, angle + time * 2);
    }
    if (!thrust) {
      return;
    }
    SPECTRUM.forEach((color, i) => {
      let a = -8,
        b = (i - 3) * spacing;
      const length =
        tail * (0.87 + 0.13 * Math.sin(30 * time + i) - 0.08 * Math.abs(i - 3));
      for (let j = 1; j <= 6; j++) {
        const u = -8 - (length * j) / 6;
        const v =
          (i - 3) * (spacing + j * 0.16) + Math.sin(12 * time - j) * j * 0.47;
        stroke(a, b, u, v, color, 2.3 - 0.18 * j);
        a = u;
        b = v;
      }
    });
  });
};

// A dotted warning shows the locked direction. The chevrons draw in towards
// the core while the ship has time to move out of the lane.
export const drawCharge = (
  vectors: Vectors,
  angle: number,
  progress: number,
  cx = 0,
  cy = 0,
  radius = CORE_RADIUS
) => {
  const dx = Math.cos(angle),
    dy = Math.sin(angle);
  const reach =
    cx || cy
      ? 1000
      : Math.min(WIDTH / 2 / Math.abs(dx), HEIGHT / 2 / Math.abs(dy));
  for (let r = radius + progress * 24; r < reach; r += 24) {
    vectors.line(
      cx + dx * r,
      cy + dy * r,
      cx + dx * (r + 10),
      cy + dy * (r + 10),
      0xff_14_23,
      2,
      0.35 + progress * 0.6
    );
  }
  for (let i = 0; i < 2; i++) {
    const r = radius + 42 * (1 - progress) + i * 14;
    for (const side of [-1, 1]) {
      vectors.line(
        cx + dx * r,
        cy + dy * r,
        cx + dx * (r - 11) - dy * side * 12,
        cy + dy * (r - 11) + dx * side * 12,
        0xff_20_33,
        3
      );
    }
  }
};

// Each wing carries one armour light. The eye brightens during lock-on.
export const drawSentry = (
  vectors: Vectors,
  x: number,
  y: number,
  rotation: number,
  hp: number,
  charge: number,
  scale: number
) => {
  const dx = Math.cos(rotation) * scale;
  const dy = Math.sin(rotation) * scale;
  vectors.visit(x, y, charge ? 190 : 26, (px, py) => {
    const cx = px - WIDTH / 2;
    const cy = py - HEIGHT / 2;
    const stroke = (
      a: number,
      b: number,
      u: number,
      v: number,
      color: number,
      width = 2.5,
      brightness = 1
    ) =>
      vectors.line(
        cx + a * dx - b * dy,
        cy + a * dy + b * dx,
        cx + u * dx - v * dy,
        cy + u * dy + v * dx,
        color,
        width,
        brightness
      );
    for (const side of [-1, 1]) {
      const wing = hp === 2 || side === 1;
      const glow = wing ? 0xff_62_0c : 0xa5_1a_23;
      stroke(-12, 0, -6, side * 15, glow);
      stroke(-6, side * 15, 14, side * 18, glow);
      stroke(14, side * 18, 1, side * 6, 0xff_24_28);
      stroke(1, side * 6, -7, 0, 0xff_24_28);
      if (wing) {
        stroke(-3, side * 11, 3, side * 12, 0xff_e1_70, 3);
      }
      stroke(1, side * 6, 10, 0, 0xff_93_15);
      if (charge) {
        const tip = 28 + 24 * (1 - charge);
        stroke(tip - 8, side * 7, tip, 0, 0xff_3d_10);
      }
    }
    stroke(0, 0, 6, 0, charge ? 0xff_ef_92 : 0xff_3d_10, 4 + charge * 4);
    if (charge) {
      for (let r = 24 + charge * 16; r < 180; r += 16) {
        stroke(r, 0, r + 6, 0, 0xff_36_14, 2, 0.45 + charge * 0.55);
      }
    }
  });
};

// The spines unfold and the eye turns hot pink when the mine starts chasing.
export const drawMine = (
  vectors: Vectors,
  x: number,
  y: number,
  rotation: number,
  radius: number,
  homing: boolean
) => {
  const reach = radius * (homing ? 1.35 : 1);
  const body = radius * 0.68;
  const eye = homing ? 0xff_18_65 : 0xbb_ff_48;
  vectors.visit(x, y, reach + 3, (px, py) => {
    const cx = px - WIDTH / 2;
    const cy = py - HEIGHT / 2;
    for (let i = 0; i < 8; i++) {
      const a = rotation + (i * TAU) / 8;
      const dx = Math.cos(a);
      const dy = Math.sin(a);
      const u = cx + body * dx;
      const v = cy + body * dy;
      vectors.line(
        u,
        v,
        cx + body * Math.cos(a + TAU / 8),
        cy + body * Math.sin(a + TAU / 8),
        0xba_ff_36,
        2.3
      );
      vectors.line(u, v, cx + reach * dx, cy + reach * dy, 0x84_ff_19, 2.7);
      if (i % 2 === 0) {
        vectors.line(
          cx + reach * dx - 2 * dy,
          cy + reach * dy + 2 * dx,
          cx + reach * dx + 2 * dy,
          cy + reach * dy - 2 * dx,
          0xf2_ff_99,
          3
        );
      }
    }
    vectors.line(cx - 4, cy, cx + 4, cy, eye, homing ? 8 : 4);
    vectors.line(cx, cy - 2, cx, cy + 2, 0xff_ff_dc, 2);
  });
};

export const drawBolt = (
  vectors: Vectors,
  x: number,
  y: number,
  angle: number,
  radius: number
) => {
  const dx = Math.cos(angle),
    dy = Math.sin(angle);
  vectors.visit(x, y, 48, (px, py) => {
    const cx = px - WIDTH / 2,
      cy = py - HEIGHT / 2;
    vectors.line(cx, cy, cx - 44 * dx, cy - 44 * dy, 0xff_03_19, 5, 0.7);
    for (const side of [-1, 1]) {
      const u = cx - dy * side * radius,
        v = cy + dx * side * radius;
      vectors.line(cx + dx * radius, cy + dy * radius, u, v, 0xff_16_29, 4);
      vectors.line(u, v, cx - dx * radius, cy - dy * radius, 0xff_16_29, 4);
      vectors.line(u, v, u - 24 * dx, v - 24 * dy, 0xff_09_31, 2);
    }
    vectors.line(
      cx + 4 * dx,
      cy + 4 * dy,
      cx - 4 * dx,
      cy - 4 * dy,
      0xff_e1_c7,
      7
    );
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
  vectors.visit(x, y, 24, (px, py) => {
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

export const POWER_COLORS = {
  rapid: 0xff_bd_25,
  shield: 0xdd_64_ff,
  twin: 0x35_fa_ff
};

// A steady glyph inside a pulsing diamond stays readable as the pickup drifts.
export const drawPickup = (
  vectors: Vectors,
  x: number,
  y: number,
  phase: number,
  power: Power
) => {
  const color = POWER_COLORS[power];
  const r = 19 + 1.5 * Math.sin(phase * 5);
  vectors.visit(x, y, 26, (px, py) => {
    const cx = px - WIDTH / 2,
      cy = py - HEIGHT / 2;
    const stroke = (a: number, b: number, u: number, v: number) =>
      vectors.line(cx + a, cy + b, cx + u, cy + v, 0xff_ff_ff, 2.6);
    for (const side of [-1, 1]) {
      for (const vertical of [-1, 1]) {
        vectors.line(cx + side * r, cy, cx, cy + vertical * r, color, 2.5);
      }
      vectors.line(
        cx + side * (r + 3),
        cy,
        cx + side * (r + 6),
        cy,
        color,
        3.5
      );
    }
    if (power === 'twin') {
      for (const side of [-1, 1]) {
        stroke(4 * side, 6, 4 * side, -6);
      }
    } else if (power === 'rapid') {
      stroke(3, -9, -5, 1);
      stroke(-5, 1, 5, -1);
      stroke(5, -1, -3, 9);
    } else {
      for (const side of [-1, 1]) {
        stroke(0, -7, 6 * side, -5);
        stroke(6 * side, -5, 5 * side, 3);
        stroke(5 * side, 3, 0, 8);
      }
    }
  });
};

// Harmless chips cool to violet. A shard with a collider keeps a
// red silhouette and a pulsing white fracture until it burns out.
export const drawDebris = (
  vectors: Vectors,
  x: number,
  y: number,
  rotation: number,
  radius: number,
  remaining: number
) => {
  const cx = x - WIDTH / 2,
    cy = y - HEIGHT / 2;
  const dx = Math.cos(rotation),
    dy = Math.sin(rotation);
  if (!radius) {
    const fade = Math.min(1, Math.max(0, remaining / 500));
    vectors.line(
      cx - 5 * dx,
      cy - 5 * dy,
      cx + 5 * dx,
      cy + 5 * dy,
      remaining > 620 ? 0xff_c5_52 : 0xbb_65_ff,
      2.4,
      fade
    );
    return;
  }
  const pulse =
    0.7 + 0.3 * Math.sin(remaining * (remaining < 650 ? 0.04 : 0.013));
  const stroke = (
    a: number,
    b: number,
    u: number,
    v: number,
    color: number,
    width: number,
    light = 1
  ) =>
    vectors.line(
      cx + radius * (a * dx - b * dy),
      cy + radius * (a * dy + b * dx),
      cx + radius * (u * dx - v * dy),
      cy + radius * (u * dy + v * dx),
      color,
      width,
      light
    );
  stroke(-1, -0.55, 0.25, -0.85, 0xff_32_13, 3);
  stroke(0.25, -0.85, 1, 0.25, 0xff_ae_49, 3);
  stroke(1, 0.25, -0.65, 0.84, 0xff_29_12, 3);
  stroke(-0.65, 0.84, -1, -0.55, 0xff_36_17, 3);
  stroke(-1, -0.55, 1, 0.25, 0xff_20_04, 7, 0.36);
  stroke(0.25, -0.85, -0.22, 0, 0xff_f3_bb, 2.5, pulse);
  stroke(-0.22, 0, 0.48, 0.43, 0xff_b4_39, 2.5, pulse);
};

// Amber dart with flickering wings and a short red wake.
export const drawDrone = (
  vectors: Vectors,
  x: number,
  y: number,
  rotation: number,
  seconds: number,
  id: number
) => {
  const dx = Math.cos(rotation),
    dy = Math.sin(rotation);
  const wing = 6 + 2 * Math.sin(seconds * 38 + id);
  vectors.visit(x, y, 19, (px, py) => {
    const cx = px - WIDTH / 2,
      cy = py - HEIGHT / 2;
    vectors.line(cx, cy, cx - 16 * dx, cy - 16 * dy, 0xff_32_07, 3, 0.72);
    for (const side of [-1, 1]) {
      const wx = cx - 5 * dx - side * wing * dy,
        wy = cy - 5 * dy + side * wing * dx;
      vectors.line(cx + 8 * dx, cy + 8 * dy, wx, wy, 0xff_b8_18, 2.4);
      vectors.line(wx, wy, cx, cy, 0xff_60_06, 1.8);
    }
    vectors.line(cx, cy, cx + 6 * dx, cy + 6 * dy, 0xff_f9_ae, 3);
  });
};

// Swept pink wings and twin violet exhausts. A charging hunter holds a
// straight course, with the locked shot marked out ahead of its nose.
export const drawHunter = (
  vectors: Vectors,
  x: number,
  y: number,
  rotation: number,
  seconds: number,
  charge: number,
  scale: number
) => {
  const dx = Math.cos(rotation) * scale,
    dy = Math.sin(rotation) * scale;
  const cx = x - WIDTH / 2,
    cy = y - HEIGHT / 2;
  const stroke = (
    a: number,
    b: number,
    u: number,
    v: number,
    color: number,
    width = 2.5,
    brightness = 1
  ) =>
    vectors.line(
      cx + a * dx - b * dy,
      cy + a * dy + b * dx,
      cx + u * dx - v * dy,
      cy + u * dy + v * dx,
      color,
      width,
      brightness
    );
  for (const side of [-1, 1]) {
    const jet = 27 + Math.sin(seconds * 38 + side) * 4;
    stroke(-8, side * 5, -jet, side * 6, 0x92_34_ff, 4, 0.72);
    stroke(-8, side * 5, -18, side * 5, 0xff_78_ff, 2);
    stroke(19, 0, 1, side * 7, 0xff_93_c7);
    stroke(1, side * 7, -15, side * 18, 0xff_19_68, 3);
    stroke(-15, side * 18, -8, side * 4, 0xff_19_68);
    stroke(-8, side * 4, 3, 0, 0xda_24_ff);
    stroke(-13, side * 16, -5, side * 13, 0xff_89_aa, 2);
    stroke(4, 0, -1, side * 4, 0xff_a4_fb, 2);
    if (charge) {
      const tip = 24 + 20 * (1 - charge);
      stroke(tip - 8, side * 7, tip, 0, 0xff_43_68);
    }
  }
  stroke(3, 0, 13, 0, charge ? 0xff_fa_d8 : 0xff_31_75, 3 + charge * 5);
  if (charge) {
    for (let r = 34 + charge * 18; r < 365; r += 18) {
      stroke(r, 0, r + 7, 0, 0xff_24_54, 2, 0.35 + charge * 0.65);
    }
  }
};
