import type { InputState } from './sim/sim';

/**
 * The benchmark's input, the same every run: fire constantly, turn, and
 * thrust in bursts. bench/arcade.ts's fingerprint plays it too.
 */
export const scriptedInput = (i: number): InputState => ({
  fire: true,
  thrust: i % 120 < 20,
  turn: Math.sin(i / 50)
});
