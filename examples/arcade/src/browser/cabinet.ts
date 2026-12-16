/// <reference lib="dom" />
import type { Practice } from '../sim/sim';
import {
  SCORE_LIMIT,
  initialsFor,
  loadScores,
  rankScores,
  storeScores,
  type Score
} from './scores';

type Mode = 'title' | 'demo' | 'play' | 'scores' | 'entry' | 'over';
const number = (value: number, digits = 5) =>
  String(value).padStart(digits, '0');

export const createCabinet = (
  change: (mode: Mode, sector: boolean, practice: Practice | undefined) => void
) => {
  const switchTable = document.querySelector('#switch-table')!;
  const best = document.querySelector('#best')!;
  const table = document.querySelector('#records')!;
  const summary = document.querySelector('#summary')!;
  const initials = document.querySelector<HTMLInputElement>('#initials')!;
  const form = document.querySelector<HTMLFormElement>('#entry')!;
  let practice: Practice | undefined;
  let sector = false;
  let scores = loadScores();
  let latest: Score | undefined;
  let mode: Mode = 'title';
  let timer: number | undefined;

  const drawTable = () => {
    document.querySelector('#board h2')!.textContent = sector
      ? 'Sector scores'
      : 'High scores';
    document.querySelector('#round')!.textContent = sector ? 'Sector' : 'Wave';
    document.querySelector('#other-scores')!.textContent = sector
      ? 'Classic scores'
      : 'Sector scores';
    table.replaceChildren();
    for (let i = 0; i < SCORE_LIMIT; i++) {
      const row = document.createElement('tr');
      const entry = scores[i];
      if (entry && entry === latest) {
        row.className = 'latest';
      }
      for (const value of [
        number(i + 1, 2),
        entry?.initials ?? '---',
        entry ? number(entry.wave, 2) : '--',
        entry ? number(entry.score) : '-----'
      ]) {
        row.insertCell().textContent = value;
      }
      table.append(row);
    }
  };

  const show = (next: Mode, playSector = sector, practiceRun?: Practice) => {
    // Game over offers a restart of the run that just ended.
    if (next !== 'over') {
      practice = next === 'play' ? practiceRun : undefined;
    }
    const useSector = next !== 'demo' && next !== 'title' && playSector;
    if (sector !== useSector) {
      sector = useSector;
      scores = loadScores(sector);
      latest = undefined;
    }
    window.clearTimeout(timer);
    mode = next;
    document.body.dataset['mode'] = mode;
    change(mode, sector, practice);
    if (mode === 'title') {
      best.textContent = number(scores[0]?.score ?? 0);
      timer = window.setTimeout(() => show('demo'), 12_000);
    } else if (mode === 'scores' || mode === 'over') {
      drawTable();
      timer = window.setTimeout(() => show('title'), 10_000);
    } else if (mode === 'entry') {
      initials.value = '';
      initials.focus();
      timer = window.setTimeout(save, 25_000);
    }
  };

  const save = () => {
    if (mode !== 'entry' || !latest) {
      return;
    }
    latest.initials = initialsFor(initials.value) || 'YOU';
    storeScores(scores, sector);
    show('scores');
  };
  initials.addEventListener('input', () => {
    initials.value = initialsFor(initials.value);
    window.clearTimeout(timer);
    timer = window.setTimeout(save, 25_000);
  });
  form.addEventListener('submit', event => {
    event.preventDefault();
    save();
  });

  const finish = (score: number, wave: number) => {
    if (mode === 'demo') {
      show(scores.length ? 'scores' : 'title');
      return;
    }
    if (mode !== 'play') {
      return;
    }
    summary.textContent = `Score ${number(score)}   ·   ${sector ? 'Sector' : 'Wave'} ${number(wave, 2)}`;
    if (practice) {
      summary.textContent = 'Practice · ' + summary.textContent;
      show('over');
      return;
    }
    latest = { initials: 'YOU', score, wave };
    scores = rankScores([...scores, latest]);
    if (scores.includes(latest)) {
      // Keep a qualifying run even if the page closes during name entry.
      storeScores(scores, sector);
      show('entry');
    } else {
      show('over');
    }
  };

  const toggleScores = () =>
    show('scores', mode === 'scores' || mode === 'over' ? !sector : sector);
  switchTable.addEventListener('click', toggleScores);
  const start = () => show('play', sector, practice);
  const swarm = () => show('play', false, 'hive');
  document.querySelector('#swarm')!.addEventListener('click', swarm);
  const practise = () => show('play', true, 'linked');
  document.querySelector('#practice')!.addEventListener('click', practise);
  document
    .querySelector('#sector')!
    .addEventListener('click', () => show('play', true));
  const title = () => show('title');
  document.querySelector('#start')!.addEventListener('click', start);
  document
    .querySelector('#show-scores')!
    .addEventListener('click', () => show('scores'));
  document
    .querySelector('#watch')!
    .addEventListener('click', () => show('demo'));
  document.querySelector('#back')!.addEventListener('click', title);

  const key = (event: KeyboardEvent) => {
    const { code, repeat } = event;
    if (mode === 'entry') {
      if (repeat || code === 'Space') {
        event.preventDefault();
      } else if (code === 'Escape') {
        save();
      }
      return true;
    }
    if (
      document.activeElement?.tagName === 'BUTTON' &&
      (code === 'Space' || code === 'Enter')
    ) {
      return true;
    }
    if (code === 'Escape') {
      if (!repeat) {
        title();
      }
      return true;
    }
    if (
      code === 'KeyR' ||
      (mode !== 'play' && (code === 'Space' || code === 'Enter'))
    ) {
      event.preventDefault();
      if (!repeat) {
        start();
      }
      return true;
    }
    if (
      (mode !== 'play' && code === 'KeyL') ||
      (mode === 'title' && code === 'KeyW')
    ) {
      if (!repeat) {
        if (code === 'KeyW') {
          swarm();
        } else {
          practise();
        }
      }
      return true;
    }
    if (mode !== 'play' && code === 'KeyS') {
      if (!repeat) {
        show('play', true);
      }
      return true;
    }
    if (mode !== 'play' && (code === 'KeyH' || code === 'KeyD')) {
      if (!repeat) {
        if (code === 'KeyH') {
          toggleScores();
        } else {
          show('demo');
        }
      }
      return true;
    }
    return false;
  };

  show('title');
  return {
    finish,
    key,
    get mode() {
      return mode;
    }
  };
};
