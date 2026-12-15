import { HEIGHT, WIDTH } from '../sim/arena';
import { TAU } from '../sim/castle';
import { createRng } from '../sim/rng';
import type { ArcadeImpact } from '../sim/sim';
import { SPECTRUM, createVectors } from './vectors';

const distance = (age: number) => (1 - Math.exp(-1.6 * age)) / 0.9;

export const createSparks = () => {
  const random = createRng(61);
  const { finish, line, model } = createVectors(1024, 100);
  const burst = ({ kind, time, x, y }: ArcadeImpact) => {
    const count = { break: 84, hit: 40, mine: 58, rebound: 18, ship: 100 }[
      kind
    ];
    const particles = Array.from({ length: count }, () => {
      const a = random() * TAU;
      const speed = (0.24 + random() ** 2) * (kind === 'break' ? 460 : 305);
      return {
        color:
          random() < 0.25
            ? 0xff_eb_80
            : SPECTRUM[Math.floor(random() * SPECTRUM.length)]!,
        dx: Math.cos(a) * speed,
        dy: Math.sin(a) * speed,
        life: 0.22 + random() * 0.64,
        width: 1.6 + random() * 2.7
      };
    });
    return { particles, time, x: x - WIDTH / 2, y: y - HEIGHT / 2 };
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

  const update = (now: number) => {
    model.count = 0;
    bursts = bursts.filter(({ time }) => now - time < 860);
    for (const { particles, time, x, y } of bursts) {
      const age = Math.max(0, (now - time) / 1000);
      const head = distance(age),
        tail = distance(Math.max(age * 0.39, age - 0.065));
      const flare = 35 * Math.max(0, 1 - age / 0.21);
      line(x - flare, y, x + flare, y, 0xff_df_97, 2);
      line(x, y - flare * 0.6, x, y + flare * 0.6, 0xff_fe_ca, 2);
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
