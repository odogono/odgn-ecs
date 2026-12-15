import { Color } from 'three';

import { HEIGHT, WIDTH, type Position } from '../sim/arena';
import { TAU } from '../sim/castle';
import { createRng } from '../sim/rng';
import { SPECTRUM, createVectors, hue } from './vectors';

const scroll = (x: number, span: number) =>
  (((x % span) + span) % span) - span / 2;
const SPOKES = 44;
const STEPS = 10;

const angle = (theta: number, depth: number, time: number) =>
  theta +
  0.36 * depth +
  0.11 * Math.sin(time * 0.3) +
  0.075 * Math.sin(4 * theta + time * 0.47 + depth * 3);

export const createSky = () => {
  const random = createRng(17);
  const stars = Array.from({ length: 390 }, () => {
    const a = random() * TAU;
    return {
      color:
        random() < 0.38
          ? 0xdb_ef_ff
          : SPECTRUM[Math.floor(random() * SPECTRUM.length)]!,
      dx: Math.cos(a),
      dy: Math.sin(a),
      phase: random(),
      size: random()
    };
  });
  const { finish, line, model } = createVectors(
    stars.length * 2 + SPOKES * (STEPS + 1) * 2,
    -150
  );
  const tint = new Color();
  // Parallax rates tile exactly across the 3x3 sector, including at a seam.
  const field = stars.map(star => ({
    ...star,
    x: random() * WIDTH,
    y: random() * HEIGHT
  }));
  const sectorSky = (time: number, grid: boolean, focus: Position) => {
    if (grid) {
      const step = 100;
      const startX = scroll(-focus.x, step) - WIDTH / 2;
      const startY = scroll(-focus.y, step) - HEIGHT / 2;
      // Fine grid lines bow slightly around the pilot and fade towards the centre.
      const warp = (x: number, y: number) => {
        const k = 1 + 0.2 * Math.exp(-(x * x + y * y) / 170_000);
        return { x: x * k, y: y * k };
      };
      for (let x = startX - step; x < WIDTH / 2 + step; x += step) {
        for (let y = startY - step; y < HEIGHT / 2 + step; y += step) {
          const p = warp(x, y);
          const strength =
            0.025 + 0.072 * Math.min(1, (x * x + y * y) / 680_000);
          hue(
            tint,
            249 +
              36 *
                Math.sin(
                  ((focus.x + x) * TAU) / 1600 + ((focus.y + y) * TAU) / 900
                ),
            0.56
          );
          for (const q of [warp(x + step, y), warp(x, y + step)]) {
            line(p.x, p.y, q.x, q.y, tint, 1.3, strength);
          }
          line(p.x - 1.6, p.y, p.x + 1.6, p.y, tint, 2, strength * 3);
        }
      }
    }
    for (const star of field) {
      const rate = star.size < 0.6 ? 1 / 3 : star.size < 0.92 ? 2 / 3 : 1;
      const x = scroll(star.x - focus.x * rate, WIDTH),
        y = scroll(star.y - focus.y * rate, HEIGHT);
      const power =
        (0.11 + 0.12 * Math.sin(time * 1.5 + star.phase * 40) ** 2) * rate;
      const size = 0.7 + rate * 0.9;
      line(x - size, y, x + size, y, star.color, size, power);
      if (star.size > 0.95) {
        line(x, y - 3, x, y + 3, star.color, 1, power);
      }
    }
  };
  const update = (time: number, tunnel: boolean, focus?: Position) => {
    model.count = 0;
    if (focus) {
      sectorSky(time, tunnel, focus);
      finish();
      return;
    }
    if (tunnel) {
      // Twist the spokes as they recede, leaving the firing lanes dark.
      const phase = (time * 0.4) % 1;
      for (let j = 0; j <= STEPS; j++) {
        const z = (j + phase) / STEPS;
        const radius = 310 + 865 * z * z;
        let x = 0,
          y = 0;
        for (let i = 0; i <= SPOKES; i++) {
          const theta = (i * TAU) / SPOKES;
          const a = angle(theta, z, time);
          const u = radius * Math.cos(a),
            v = radius * Math.sin(a) * (0.93 - 0.26 * z);
          if (i) {
            const depth = Math.max(0, z - 0.1);
            const r = 310 + 865 * depth * depth;
            const b = angle(theta, depth, time);
            hue(
              tint,
              238 +
                48 * Math.sin(theta * 3 + z * 3 + time * 0.66) +
                26 * Math.cos(time * 0.6),
              0.56
            );
            const intensity = 0.007 + 0.116 * z * z;
            line(x, y, u, v, tint, 1.5, intensity);
            line(
              u,
              v,
              r * Math.cos(b),
              r * Math.sin(b) * (0.93 - 0.26 * depth),
              tint,
              1.5,
              intensity
            );
          }
          x = u;
          y = v;
        }
      }
    }
    for (const { color, dx, dy, phase, size } of stars) {
      const z = (phase + time * (0.018 + 0.017 * size)) % 1;
      const r = 85 + z * z * 900;
      const end = r + 1 + z ** 4 * size * 22;
      const strength =
        (0.085 + 0.19 * Math.sin(time * 1.8 + phase * 40) ** 2) *
        Math.min(1, r / 400);
      line(dx * r, dy * r, dx * end, dy * end, color, 0.9 + size, strength);
      if (size > 0.97 && r > 325) {
        line(dx * r - 5, dy * r, dx * r + 5, dy * r, 0xaf_cc_ff, 1.5, strength);
      }
    }
    finish();
  };
  return { model, update };
};
