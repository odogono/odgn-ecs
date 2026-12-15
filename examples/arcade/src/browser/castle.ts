import { Color, Group } from 'three';

import {
  CORE_RADIUS,
  PLATE_HP,
  RINGS,
  SHIELD_WIDTH,
  TAU,
  halfArc,
  type RingState
} from '../sim/castle';
import { createExplosion, impactTime } from './explosion';
import { createKeep } from './keep';
import { createVectors, hue } from './vectors';

const COLORS = [0xff_aa_22, 0xff_16_8c, 0x18_ff_cc];
const HUES = [39, 322, 167];

const makeRing = (ring: (typeof RINGS)[number], baseHue: number) => {
  const { radius, segments, spin } = ring;
  const { finish, line, model } = createVectors(segments * (16 + PLATE_HP), 5);
  const half = halfArc(ring) - 2 / radius;
  const d = SHIELD_WIDTH / 2;
  const tint = new Color();
  const outer = new Color();
  // Build a chamfered arc in plate-local coordinates once. Every slot
  // shares this profile, including the lip recessed behind the inner edge.
  const point = (offset: number, a: number) => ({
    x: (radius + offset) * Math.cos(a),
    y: (radius + offset) * Math.sin(a)
  });
  const h = half - 4 / radius;
  const outline = [
    point(d, -h),
    point(d, 0),
    point(d, h),
    point(d - 4, half),
    point(4 - d, half),
    point(-d, h),
    point(-d, 0),
    point(-d, -h),
    point(4 - d, -half),
    point(d - 4, -half)
  ];
  const lamps = Array.from({ length: PLATE_HP }, (_, i) =>
    point(0, ((i - (PLATE_HP - 1) / 2) * 9) / radius)
  );
  const trail = Math.sign(spin) * half;
  const lip = [
    point(d + 4, -trail * 1.28),
    point(d + 5, 0),
    point(d + 4, trail * 0.65)
  ] as const;
  let lastTime = -Infinity;
  let last: RingState['plates'] = [];
  const changed = new Float64Array(segments).fill(-Infinity);
  const update = (angle: number, plates: RingState['plates'], time: number) => {
    if (time < lastTime) {
      // A restart resets World time, including the clock for repair flashes.
      last = [];
      changed.fill(-Infinity);
    }
    lastTime = time;
    model.count = 0;
    let count = 0;
    plates.forEach(({ hp }, i) => {
      const old = last[i]?.hp;
      if (old !== undefined && old !== hp) {
        changed[i] = time;
      }
      if (!hp) {
        return;
      }
      count++;
      const a = angle + (i * TAU) / segments;
      const cos = Math.cos(a),
        sin = Math.sin(a);
      const stroke = (
        p: (typeof outline)[number],
        q: (typeof outline)[number],
        color: Color | number,
        width: number,
        brightness: number,
        offset = 0
      ) => {
        line(
          (p.x + offset) * cos - p.y * sin,
          (p.x + offset) * sin + p.y * cos,
          (q.x + offset) * cos - q.y * sin,
          (q.x + offset) * sin + q.y * cos,
          color,
          width,
          brightness
        );
      };
      const tone =
        baseHue +
        15 * Math.sin(a * 3 + time * 1.4) +
        6 * Math.sin(a * 5 - time * 1.1);
      const strength = 0.2 + (0.8 * hp) / PLATE_HP;
      const age = time - changed[i]!;
      const flash = Math.max(0, 1 - age * 9);
      hue(tint, tone, 0.56 + flash * 0.4);
      hue(outer, tone, 0.68 + flash * 0.29);
      for (let k = 0; k < outline.length; k++) {
        const from = outline[k]!,
          to = outline[(k + 1) % outline.length]!;
        stroke(from, to, k < 2 ? outer : tint, k < 2 ? 2.6 : 2.1, strength);
        if (k >= 4 && k < 8) {
          stroke(from, to, tint, 1.3, 0.25 * strength, -4);
        }
      }
      stroke(lip[0], lip[1], tint, 1.4, 0.27 * strength);
      stroke(lip[1], lip[2], tint, 1.4, 0.27 * strength);
      for (let j = 0; j < hp; j++) {
        const p = lamps[j]!;
        stroke(
          { x: p.x - 2.4, y: p.y },
          { x: p.x + 2.4, y: p.y },
          0xff_ff_ff,
          4.8,
          1
        );
      }
    });
    last = plates;
    finish();
    return count;
  };
  return { model, update };
};

export const createCastle = () => {
  const model = new Group();
  const keep = createKeep();
  const explosion = createExplosion();
  model.add(keep.model, explosion.model);
  let survivingRings: RingState[] = [];
  const rings = RINGS.map((ring, i) => {
    const shield = makeRing(ring, HUES[i]!);
    model.add(shield.model);
    return shield;
  });
  model.visible = false;
  const update = (
    states: RingState[],
    previous: RingState[] | undefined,
    t: number,
    time: number,
    blastAge: number | null,
    wave: number
  ) => {
    model.visible = states.length > 0 || blastAge !== null;
    keep.update(time);
    if (blastAge !== null) {
      if (!explosion.model.visible) {
        survivingRings = previous?.length ? previous : survivingRings;
        explosion.start(survivingRings, COLORS, wave);
      }
      explosion.update(blastAge);
      keep.model.visible = blastAge < impactTime(CORE_RADIUS);
      rings.forEach((shield, i) => {
        const ring = RINGS[i]!;
        const state = survivingRings[i];
        shield.model.visible = !!state && blastAge < impactTime(ring.radius);
        if (state && shield.model.visible) {
          shield.update(state.angle + ring.spin * blastAge, state.plates, time);
        }
      });
      return 0;
    }
    survivingRings = states;
    explosion.model.visible = false;
    keep.model.visible = true;
    return states.reduce((count, { angle, plates }, i) => {
      const old = previous?.[i]?.angle ?? angle;
      rings[i]!.model.visible = true;
      return count + rings[i]!.update(old + (angle - old) * t, plates, time);
    }, 0);
  };
  return { model, update };
};
