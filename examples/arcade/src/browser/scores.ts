/// <reference lib="dom" />
export type Score = { initials: string; score: number; wave: number };
export const SCORE_LIMIT = 5;

export const rankScores = (scores: Score[]) =>
  scores
    .filter(
      entry =>
        entry &&
        typeof entry.initials === 'string' &&
        /^[\dA-Z]{1,3}$/.test(entry.initials) &&
        Number.isSafeInteger(entry.score) &&
        entry.score > 0 &&
        Number.isSafeInteger(entry.wave) &&
        entry.wave > 0
    )
    .sort((a, b) => b.score - a.score || b.wave - a.wave)
    .slice(0, SCORE_LIMIT);

export const initialsFor = (value: string) =>
  value
    .toUpperCase()
    .replaceAll(/[^\dA-Z]/g, '')
    .slice(0, 3);

const key = (sector: boolean) =>
  sector ? 'afterglow-sector-scores' : 'afterglow-scores';

export const loadScores = (sector = false): Score[] => {
  try {
    const saved = JSON.parse(localStorage.getItem(key(sector)) ?? '[]');
    return Array.isArray(saved) ? rankScores(saved) : [];
  } catch {
    return [];
  }
};

export const storeScores = (scores: Score[], sector = false) => {
  try {
    localStorage.setItem(key(sector), JSON.stringify(scores));
  } catch {
    // The current tab still has the table when storage is unavailable.
  }
};
