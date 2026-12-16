import {
  CHARGE_MS,
  FLIGHT_MS,
  INTRO_MS,
  KEEP_MS,
  PLATE_STEP_MS,
  RINGS,
  TAU,
  impactTime
} from '../sim/castle';
import { createRng } from '../sim/rng';
import { LOCK_MS } from '../sim/sentries';
import { REBUILD_MS, type ArcadeCue, type ArcadeImpact } from '../sim/sim';

export type Effect =
  | ArcadeCue['kind']
  | ArcadeImpact['kind']
  | 'engine'
  | 'intro'
  | 'castle'
  | 'respawn'
  | 'sever'
  | 'gameOver';
export const durations = {
  armour: 0.52,
  bolt: 0.42,
  break: 0.36,
  castle: 1.48,
  charge: CHARGE_MS / 1000,
  debris: 0.26,
  drone: 0.16,
  engine: 2,
  gameOver: 1.2,
  hit: 0.19,
  homing: 0.32,
  hunter: 0.43,
  intercept: 0.58,
  intro: INTRO_MS / 1000,
  lock: LOCK_MS / 1000,
  mine: 0.35,
  mineLaunch: 0.25,
  pickup: 0.52,
  rebound: 0.29,
  respawn: REBUILD_MS / 1000,
  sentry: 0.4,
  sentryHit: 0.16,
  sever: 0.72,
  ship: 0.76,
  shot: 0.13,
  swarm: 0.62
} satisfies Record<Effect, number>;

export const SAMPLE_RATE = 24_000;

// Render each voice once. All times are seconds and pitches are in Hz.
export const renderEffect = (effect: Effect) => {
  const duration = durations[effect];
  const samples = new Float32Array(Math.round(duration * SAMPLE_RATE));
  const random = createRng(71);
  const mix = (
    start: number,
    length: number,
    voice: (t: number, progress: number) => number
  ) => {
    const offset = Math.round(start * SAMPLE_RATE);
    const count = Math.round(length * SAMPLE_RATE);
    for (let i = 0; i < count && i + offset < samples.length; i++) {
      samples[i + offset]! += voice(i / SAMPLE_RATE, i / count);
    }
  };

  // An exponential pitch sweep with a soft attack and an optional bright overtone.
  const tone = (
    start: number,
    length: number,
    from: number,
    to: number,
    level: number,
    bright = 0,
    attack = 0.003
  ) => {
    let phase = 0;
    const step = (to / from) ** (1 / (length * SAMPLE_RATE));
    let frequency = from;
    mix(start, length, (t, p) => {
      phase += (TAU * frequency) / SAMPLE_RATE;
      frequency *= step;
      const envelope = Math.min(1, t / attack) * (1 - p) ** 2;
      return (
        level * envelope * (Math.sin(phase) + bright * Math.sin(phase * 3))
      );
    });
  };
  const noise = (
    start: number,
    length: number,
    level: number,
    cutoff: number,
    attack = 0.003
  ) => {
    let low = 0;
    mix(start, length, (t, p) => {
      low += (random() * 2 - 1 - low) * cutoff;
      return low * level * Math.min(1, t / attack) * (1 - p) ** 2;
    });
  };

  switch (effect) {
    case 'shot':
      tone(0, duration, 1180, 135, 0.19, 0.24);
      tone(0.008, 0.075, 610, 85, 0.11);
      break;
    case 'hit':
      tone(0, duration, 740, 685, 0.19);
      tone(0, 0.1, 1199, 1110, 0.11);
      noise(0, 0.045, 0.12, 0.9);
      break;
    case 'break':
      noise(0, 0.25, 0.42, 0.64);
      for (let i = 0; i < 6; i++) {
        const pitch = 800 + random() * 1300;
        tone(i * 0.022, 0.2, pitch, pitch * 0.4, 0.095);
      }
      break;
    case 'pickup':
      [523, 784, 1046, 1568].forEach((hz, i) =>
        tone(i * 0.065, 0.3, hz, hz * 1.02, 0.2, 0.16)
      );
      break;
    case 'armour':
      noise(0, 0.18, 0.4, 0.5);
      tone(0, duration, 350, 72, 0.32, 0.32);
      tone(0.08, 0.42, 580, 1190, 0.23, 0.16);
      break;
    case 'rebound':
      tone(0, duration, 115, 480, 0.28, 0.32);
      tone(0.03, 0.18, 232, 965, 0.11);
      break;
    case 'charge':
      tone(0, duration, 260, 1480, 0.32, 0.25, 0.023);
      break;
    case 'bolt':
      tone(0, duration, 392, 48, 0.32, 0.42);
      tone(0.012, 0.25, 415, 73, 0.18);
      noise(0, 0.14, 0.22, 0.45);
      break;
    case 'intercept':
      for (const delay of [0, 0.21]) {
        tone(delay, 0.32, 295, 910, 0.17, 0.3);
        tone(delay, 0.29, 300, 810, 0.14);
      }
      break;
    case 'swarm':
      for (const delay of [0, 0.09, 0.18]) {
        tone(delay, 0.4, 165, 930, 0.13, 0.35);
        tone(delay, 0.37, 173, 1050, 0.09);
      }
      break;
    case 'debris':
      noise(0, 0.17, 0.25, 0.78);
      tone(0, duration, 710, 110, 0.18, 0.32);
      tone(0.035, 0.14, 1420, 375, 0.12);
      break;
    case 'drone':
      tone(0, duration, 1240, 125, 0.095, 0.3);
      noise(0, 0.08, 0.075, 0.7);
      break;
    case 'hunter':
      noise(0, 0.34, 0.46, 0.75);
      tone(0, duration, 560, 58, 0.28, 0.25);
      tone(0.03, 0.26, 1570, 180, 0.17);
      break;
    case 'lock':
      [660, 880, 1320].forEach((hz, i) =>
        tone((i * duration) / 3, duration / 3, hz, hz * 1.04, 0.17, 0.2)
      );
      break;
    case 'sentryHit':
      tone(0, duration, 1430, 790, 0.22, 0.33);
      noise(0, 0.07, 0.13, 0.88);
      break;
    case 'sentry':
      noise(0, duration, 0.48, 0.6);
      tone(0, duration, 490, 55, 0.29, 0.36);
      tone(0.07, 0.27, 238, 43, 0.21);
      break;
    case 'mineLaunch':
      tone(0, duration, 140, 390, 0.15, 0.4);
      break;
    case 'homing':
      tone(0, 0.13, 445, 820, 0.15, 0.25);
      tone(0.12, 0.2, 665, 1220, 0.16, 0.25);
      break;
    case 'mine':
      noise(0, 0.28, 0.44, 0.48);
      tone(0, duration, 255, 48, 0.33);
      tone(0.04, 0.21, 1046, 1568, 0.12);
      break;
    case 'sever':
      [1318, 988, 659, 330].forEach((hz, i) =>
        tone(0.22 + i * 0.09, 0.23, hz, hz * 0.62, 0.22, 0.32)
      );
      break;
    case 'ship':
      tone(0, duration, 405, 39, 0.28, 0.3);
      noise(0, 0.5, 0.65, 0.44);
      noise(0.12, 0.62, 0.6, 0.11);
      break;
    case 'castle':
      // The three secondary blasts follow the expanding shockwave.
      tone(0, duration, 109, 32, 0.42, 0.17);
      noise(0, 0.4, 0.48, 0.65);
      for (const { radius } of RINGS) {
        const at = impactTime(radius);
        tone(at, 0.45, 178, 44, 0.18);
        noise(at, 0.68, 0.53, 0.19);
      }
      noise(0.14, 1.32, 0.78, 0.055, 0.09);
      break;
    case 'respawn':
      [330, 440, 660, 880].forEach((hz, i) =>
        tone(i * 0.11, 0.31, hz * 0.86, hz, 0.15, 0.14)
      );
      break;
    case 'gameOver':
      [392, 330, 294, 196].forEach((hz, i) =>
        tone(0.18 + i * 0.17, 0.5, hz, hz * 0.97, 0.19, 0.2)
      );
      break;
    case 'intro': {
      tone(0, 0.59, 65, 330, 0.26, 0.3, 0.1);
      // A quiet arpeggio follows the plates as they light up.
      const notes = [262, 330, 392, 494, 523, 659, 784];
      let slot = 0;
      for (const { segments } of RINGS) {
        for (let i = 0; i < segments; i++) {
          const hz = notes[slot % notes.length]!;
          tone(
            (KEEP_MS + slot * PLATE_STEP_MS) / 1000,
            0.12,
            hz,
            hz,
            0.083,
            0.18
          );
          slot++;
        }
      }
      const fly = (INTRO_MS - FLIGHT_MS) / 1000;
      noise(fly, 1.32, 0.65, 0.12, 0.38);
      tone(fly, 1.34, 460, 62, 0.25, 0.18, 0.35);
      break;
    }
    case 'engine': {
      // Whole cycles meet at the loop boundary. Taper just the noise at the seam.
      let low = 0;
      mix(0, duration, t => {
        low += (random() * 2 - 1 - low) * 0.13;
        const rumble = Math.sin(TAU * 64 * t) + 0.45 * Math.sin(TAU * 129 * t);
        const edge = Math.min(1, t * 120, (duration - t) * 120);
        return 0.083 * rumble + low * 0.28 * edge;
      });
      break;
    }
  }
  return samples;
};
