import { Color, Group } from 'three';

import {
  CORE_RADIUS,
  KEEP_MS,
  PLATE_MS,
  PLATE_STEP_MS,
  RINGS,
  SHIELD_WIDTH,
  TAU,
  halfArc,
  impactTime,
  type RingState
} from '../sim/castle';
import { MAX_PLATE_HP, castleForWave, type CastleName } from '../sim/waves';
import { createExplosion } from './explosion';
import { createKeep, styles } from './keep';
import { createVectors, hue } from './vectors';

const makeRing = (ring: (typeof RINGS)[number]) => {
  const { radius, segments } = ring;
  const { finish, line, model } = createVectors(
    segments * (10 + MAX_PLATE_HP),
    5
  );
  const half = halfArc(ring) - 2 / radius;
  const d = SHIELD_WIDTH / 2;
  const tint = new Color();
  const outer = new Color();
  // Build one chamfered outline shared by every slot on the ring.
  const point = (offset: number, a: number) => ({
    x: (radius + offset) * Math.cos(a),
    y: (radius + offset) * Math.sin(a)
  });
  const h = half - 3 / radius;
  const outline = [
    point(d, -h),
    point(d, 0),
    point(d, h),
    point(d - 3, half),
    point(3 - d, half),
    point(-d, h),
    point(-d, 0),
    point(-d, -h),
    point(3 - d, -half),
    point(d - 3, -half)
  ];
  const lamps = Array.from({ length: MAX_PLATE_HP + 1 }, (_, hp) =>
    Array.from({ length: hp }, (_, i) =>
      point(0, ((i - (hp - 1) / 2) * 9) / radius)
    )
  );
  let lastTime = -Infinity;
  let last: RingState['plates'] = [];
  const changed = new Float64Array(segments).fill(-Infinity);
  const update = (
    angle: number,
    { plates, spin }: RingState,
    baseHue: number,
    time: number,
    assemblyMs = Infinity
  ) => {
    if (time < lastTime) {
      // A restart resets World time, including the clock for repair flashes.
      last = [];
      changed.fill(-Infinity);
    }
    lastTime = time;
    model.count = 0;
    let count = 0;
    plates.forEach(({ hp, max }, i) => {
      const old = last[i]?.hp;
      if (old !== undefined && old !== hp) {
        changed[i] = time;
      }
      if (!hp) {
        return;
      }
      // Trace each ring in its direction of rotation. Each plate grows
      // along its arc, with a short flash as the next plates appear.
      const slot = spin > 0 ? i : (segments - i) % segments;
      const ageMs = assemblyMs - slot * PLATE_STEP_MS;
      if (ageMs <= 0) {
        return;
      }
      const progress = Math.min(1, ageMs / PLATE_MS);
      const length = 1 - (1 - progress) ** 3;
      count++;
      const a = angle + (i * TAU) / segments;
      const cos = Math.cos(a),
        sin = Math.sin(a);
      const stroke = (
        p: (typeof outline)[number],
        q: (typeof outline)[number],
        color: Color | number,
        width: number,
        brightness: number
      ) => {
        line(
          p.x * cos - p.y * length * sin,
          p.x * sin + p.y * length * cos,
          q.x * cos - q.y * length * sin,
          q.x * sin + q.y * length * cos,
          color,
          width,
          brightness
        );
      };
      const tone =
        baseHue +
        15 * Math.sin(a * 3 + time * 1.4) +
        6 * Math.sin(a * 5 - time * 1.1);
      const strength = 0.2 + (0.8 * hp) / max;
      const age = time - changed[i]!;
      const flash = Math.max(1 - progress, 1 - age * 9);
      hue(tint, tone, 0.56 + flash * 0.4);
      hue(outer, tone, 0.68 + flash * 0.29);
      for (let k = 0; k < outline.length; k++) {
        const from = outline[k]!,
          to = outline[(k + 1) % outline.length]!;
        stroke(from, to, k < 2 ? outer : tint, k < 2 ? 2 : 1.6, strength);
      }
      for (const p of lamps[hp]!) {
        stroke(
          { x: p.x - 1.6, y: p.y },
          { x: p.x + 1.6, y: p.y },
          0xff_ff_ff,
          3.2,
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
  const keeps = new Map<CastleName, ReturnType<typeof createKeep>>();
  const explosion = createExplosion();
  model.add(explosion.model);
  let survivingRings: RingState[] = [];
  const rings = RINGS.map(ring => {
    const shield = makeRing(ring);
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
    wave: number,
    radius: number,
    introMs: number,
    physicalDebris: boolean
  ) => {
    const { name } = castleForWave(wave);
    const { hues } = styles[name];
    let keep = keeps.get(name);
    if (!keep) {
      keep = createKeep(name);
      keeps.set(name, keep);
      model.add(keep.model);
    }
    for (const [key, entry] of keeps) {
      entry.model.visible = key === name;
    }
    model.visible = states.length > 0 || blastAge !== null;
    keep.update(time, Math.min(1, introMs / KEEP_MS));
    keep.model.scale.multiplyScalar(radius / CORE_RADIUS);
    if (blastAge !== null) {
      if (!explosion.model.visible) {
        survivingRings = previous?.length ? previous : survivingRings;
        // In ongoing battles the simulation supplies the broken plates.
        explosion.start(physicalDebris ? [] : survivingRings, hues, wave);
      }
      explosion.update(blastAge);
      keep.model.visible = blastAge < impactTime(radius);
      rings.forEach((shield, i) => {
        const ring = RINGS[i]!;
        const state = survivingRings[i];
        shield.model.visible = !!state && blastAge < impactTime(ring.radius);
        if (state && shield.model.visible) {
          shield.update(
            state.angle + state.spin * blastAge,
            state,
            hues[i]!,
            time
          );
        }
      });
      return 0;
    }
    for (const shield of rings) {
      shield.model.visible = false;
    }
    survivingRings = states;
    explosion.model.visible = false;
    let assemblyMs = introMs - KEEP_MS;
    return states.reduce((count, state, i) => {
      const { angle, plates } = state;
      const old = previous?.[i]?.angle ?? angle;
      rings[i]!.model.visible = true;
      const visible = rings[i]!.update(
        old + (angle - old) * t,
        state,
        hues[i]!,
        time,
        assemblyMs
      );
      assemblyMs -= plates.length * PLATE_STEP_MS;
      return count + visible;
    }, 0);
  };
  return { model, update };
};

// The title uses the same hull and plate strokes as play, seen at a low angle.
export const createShowcase = () => {
  const model = new Group();
  const keep = createKeep();
  model.add(keep.model);
  model.scale.setScalar(1.52);
  model.position.z = 16;
  const { armour, spin } = castleForWave(1);
  const rings = RINGS.map((ring, i) => {
    const shield = makeRing(ring);
    const hp = armour[i]!;
    const state = {
      angle: 0,
      plates: Array.from({ length: ring.segments }, () => ({
        hp,
        max: hp,
        repairAt: 0
      })),
      spin: spin[i]!
    };
    model.add(shield.model);
    return (time: number) => {
      shield.model.rotation.x = 1.16 + 0.06 * Math.sin(time * 0.7 + i * 0.4);
      shield.update(state.spin * time, state, styles.Citadel.hues[i]!, time);
    };
  });
  const update = (time: number) => {
    model.rotation.y = 0.085 * Math.sin(time * 0.5);
    keep.update(time);
    for (const rotate of rings) {
      rotate(time);
    }
  };
  return { model, update };
};
