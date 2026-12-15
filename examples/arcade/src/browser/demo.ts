import { INTRO_MS } from '../sim/castle';
import { FRAME_MS, type InputState } from '../sim/sim';

export const DEMO_SEED = 1;
export const DEMO_MS = 20_000;

// Replay ordinary controls on fixed simulation Frames, independent of the
// display's refresh rate. Brake the fly-in, then turn back to breach Citadel.
export const demoInput = (frame: number): InputState => {
  const t = frame - Math.ceil(INTRO_MS / FRAME_MS);
  if (frame < 680) {
    return {
      fire: t >= 67,
      thrust: t >= 47 && t < 66,
      turn: t < 0 ? 0 : t < 47 ? 1 : t >= 67 && t < 86 ? -1 : 0
    };
  }
  // On Vortex, accelerate through the wrap and fire across the arena.
  const held = (start: number, end: number) => frame >= start && frame < end;
  return {
    fire: frame >= 795,
    thrust: frame < 730 || held(915, 944),
    turn: held(795, 818) || held(1000, 1020) ? 1 : held(900, 927) ? -1 : 0
  };
};
