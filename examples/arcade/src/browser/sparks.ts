import {
  HEIGHT,
  SECTOR,
  WIDTH,
  displacement,
  type Position
} from '../sim/arena';
import { TAU } from '../sim/castle';
import { createRng } from '../sim/rng';
import type { ArcadeImpact } from '../sim/sim';
import { SPECTRUM, createVectors } from './vectors';

const distance = (age: number) => (1 - Math.exp(-1.6 * age)) / 0.9;

export const createSparks = () => {
  const random = createRng(61);
  const { finish, line, model } = createVectors(1024, 100);
  const burst = (impact: ArcadeImpact) => {
    const { kind, time, x, y } = impact;
    // Clip the reflected fan to the side the shot came from, even at grazing angles.
    let start = 0,
      end = TAU;
    if ('normal' in impact) {
      const spread = kind === 'break' ? 1.15 : 0.85;
      start =
        impact.normal + Math.max(-Math.PI / 2, impact.deflection - spread);
      end = impact.normal + Math.min(Math.PI / 2, impact.deflection + spread);
    }
    const count = {
      armour: 48,
      break: 50,
      debris: 24,
      drone: 12,
      hit: 22,
      hunter: 48,
      mine: 58,
      rebound: 18,
      sentry: 52,
      sentryHit: 12,
      ship: 48
    }[kind];
    const speedScale = kind === 'break' ? 300 : kind === 'hit' ? 215 : 305;
    const particles = Array.from({ length: count }, () => {
      const a = start + random() * (end - start);
      const speed = (0.24 + random() ** 2) * speedScale;
      return {
        color:
          random() < 0.25
            ? 0xff_eb_80
            : SPECTRUM[Math.floor(random() * SPECTRUM.length)]!,
        dx: Math.cos(a) * speed,
        dy: Math.sin(a) * speed,
        life: 0.22 + random() * ('normal' in impact ? 0.28 : 0.64),
        width: 1.6 + random() * 2.7
      };
    });
    return {
      normal: 'normal' in impact ? impact.normal : undefined,
      particles,
      time,
      x,
      y
    };
  };
  let bursts: ReturnType<typeof burst>[] = [];
  let lastBounce = -Infinity;
  const add = (impacts: ArcadeImpact[]) => {
    for (const impact of impacts) {
      if (impact.kind === 'rebound') {
        if (impact.time - lastBounce < 100) {
          continue;
        }
        lastBounce = impact.time;
      }
      bursts.push(burst(impact));
    }
  };
  const clear = () => {
    lastBounce = -Infinity;
    bursts = [];
    model.count = 0;
  };

  const update = (now: number, focus?: Position) => {
    model.count = 0;
    bursts = bursts.filter(({ time }) => now - time < 860);
    for (const burst of bursts) {
      const { normal, particles, time } = burst;
      const { x, y } = focus
        ? displacement(focus, burst, SECTOR)
        : { x: burst.x - WIDTH / 2, y: burst.y - HEIGHT / 2 };
      const age = Math.max(0, (now - time) / 1000);
      const head = distance(age),
        tail = distance(Math.max(age * 0.39, age - 0.065));
      const flare = 35 * Math.max(0, 1 - age / 0.21);
      if (normal === undefined) {
        line(x - flare, y, x + flare, y, 0xff_df_97, 2);
        line(x, y - flare * 0.6, x, y + flare * 0.6, 0xff_fe_ca, 2);
      } else {
        line(
          x,
          y,
          x + Math.cos(normal) * flare * 0.45,
          y + Math.sin(normal) * flare * 0.45,
          0xff_fe_ca,
          3
        );
      }
      for (const p of particles) {
        const fade = 1 - age / p.life;
        if (fade <= 0) {
          continue;
        }
        line(
          x + p.dx * tail,
          y + p.dy * tail,
          x + p.dx * head,
          y + p.dy * head,
          p.color,
          p.width * fade + 0.4,
          fade
        );
      }
    }
    finish();
  };
  return { add, clear, model, update };
};
