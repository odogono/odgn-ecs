import { expect, test } from 'bun:test';

import { DEMO_MS, DEMO_SEED, demoInput } from '../browser/demo';
import { initialsFor, rankScores } from '../browser/scores';
import { FRAME_MS, createSim } from '../sim/sim';

test('the attract replay breaches Citadel and fights Vortex on ordinary controls', async () => {
  const sim = await createSim({ seed: DEMO_SEED });
  for (let frame = 0; frame < DEMO_MS / FRAME_MS; frame++) {
    sim.frame(demoInput(frame));
  }
  const state = sim.snapshot();
  expect(state.wave).toBe(2);
  expect(state.lives).toBeGreaterThan(0);
  expect(state.score).toBeGreaterThan(500);
  expect(state.rings!.some(r => r.plates.some(p => p.hp < p.max))).toBe(true);
  await sim.world.close();
});

test('the top five rank by score, then wave, keeping earlier ties ahead', () => {
  const entries = [30, 20, 50, 40, 10, 20].map((score, i) => ({
    initials: 'P' + i,
    score,
    wave: 1
  }));
  entries.push({ initials: 'ACE', score: 30, wave: 2 });
  expect(rankScores(entries).map(e => e.initials)).toEqual([
    'P2',
    'P3',
    'ACE',
    'P0',
    'P1'
  ]);
});

test('empty scores and malformed records cannot take a place', () => {
  expect(
    rankScores([
      { initials: 'AAA', score: 0, wave: 1 },
      { initials: 'BAD', score: Infinity, wave: 1 },
      { initials: 'BAD', score: 20, wave: 0 },
      { initials: 'ABCD', score: 10, wave: 1 }
    ])
  ).toEqual([]);
  expect(initialsFor(' a-b2d')).toBe('AB2');
  expect(initialsFor('')).toBe('');
});
