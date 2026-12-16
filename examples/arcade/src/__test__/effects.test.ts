import { expect, test } from 'bun:test';

import {
  SAMPLE_RATE,
  durations,
  renderEffect,
  type Effect
} from '../browser/effects';

test('each effect produces a non-silent, unclipped waveform with quiet endpoints', () => {
  for (const effect of Object.keys(durations) as Effect[]) {
    const samples = renderEffect(effect);
    expect(samples.length).toBe(Math.round(durations[effect] * SAMPLE_RATE));
    let peak = 0;
    for (const value of samples) {
      peak = Math.max(peak, Math.abs(value));
    }
    expect(peak).toBeGreaterThan(0.05);
    expect(peak).toBeLessThan(1);
    expect(Math.abs(samples[0]!)).toBeLessThan(0.01);
    expect(Math.abs(samples.at(-1)!)).toBeLessThan(0.01);
  }
});
