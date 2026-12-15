/// <reference lib="dom" />
/**
 * The arcade page: starts the Worker that owns the World, sends it the
 * keyboard each time it changes, and draws each snapshot with Three.js.
 * The simulation is 2D; only the presentation is 3D.
 */
import { Color, Scene, WebGLRenderer } from 'three';

import { HEIGHT, WIDTH, wrappedLerp } from '../sim/arena';
import { CHARGE_MS, INTRO_MS } from '../sim/castle';
import { BREAKUP_MS, FRAME_MS, type InputState } from '../sim/sim';
import { castleForWave } from '../sim/waves';
import { createCamera } from './camera';
import { createCastle } from './castle';
import { createGlow } from './glow';
import { styles } from './keep';
import { KIND, STRIDE, type FromWorker, type ToWorker } from './protocol';
import { createShip } from './ship';
import { createSky } from './sky';
import { createSound } from './sound';
import { createSparks } from './sparks';
import {
  createVectors,
  drawBolt,
  drawBullet,
  drawCharge,
  drawMine,
  drawShipEffects
} from './vectors';

type FrameMessage = Extract<FromWorker, { type: 'frame' }>;

const canvas = document.querySelector<HTMLCanvasElement>('#game')!;
const banner = document.querySelector<HTMLDivElement>('#banner')!;

const renderer = new WebGLRenderer({ canvas });
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
const render = createGlow(renderer);
const scene = new Scene();
scene.background = new Color(0x01_00_08);
const camera = createCamera();
const castle = createCastle();
const sky = createSky();
const sparks = createSparks();
const actors = createVectors(1024, 110);
const ship = createShip(camera.position.y, actors.model.position.y);
scene.add(sky.model, castle.model, sparks.model, ship.model, actors.model);
const glowLevels = [1.5, 2.5, 0];
let glowIndex = 0;
let tunnel = !window.matchMedia('(prefers-reduced-motion: reduce)').matches;
const score = document.querySelector('#score')!;
const wave = document.querySelector('#wave')!;
const castleName = document.querySelector('#castle-name')!;
const trait = document.querySelector<HTMLElement>('#trait')!;
let shownWave = 0;
const lives = document.querySelector<HTMLElement>('#lives')!;
const shieldCount = document.querySelector('#shields')!;
const timing = document.querySelector('#timing')!;
const soundButton = document.querySelector<HTMLButtonElement>('#sound')!;
const sound = createSound(soundButton);
canvas.addEventListener('pointerdown', sound.unlock);

// Keep the entire arena in view, including both ends of each wrap.
const resize = new ResizeObserver(([entry]) => {
  const { height, width } = entry!.contentRect;
  const fit = Math.min(width / WIDTH, height / HEIGHT);
  renderer.setSize(WIDTH * fit, HEIGHT * fit);
});
resize.observe(document.querySelector('#arena')!);

// --- the World, in its Worker ---

const worker = new Worker('./worker.js', { type: 'module' });
const post = (message: ToWorker) => worker.postMessage(message);

let previous: FrameMessage | undefined;
let current: FrameMessage | undefined;
let currentAt = 0;
let error: string | undefined;

worker.addEventListener('message', (event: MessageEvent<FromWorker>) => {
  const message = event.data;
  if (message.type === 'error') {
    sound.reset();
    ({ message: error } = message);
    return;
  }
  sound.frame(message, current, thrustHeld());
  sparks.add(message.impacts);
  previous = current;
  current = message;
  currentAt = performance.now();
});
worker.addEventListener('error', event => {
  sound.reset();
  error = event.message;
});

// --- input ---

const controls = new Set([
  'ArrowLeft',
  'ArrowRight',
  'ArrowUp',
  'KeyA',
  'KeyD',
  'KeyW',
  'KeyR',
  'KeyT',
  'KeyG',
  'Space'
]);
const held = new Set<string>();
const thrustHeld = () => held.has('ArrowUp') || held.has('KeyW');
let sent = '';
const sendInput = () => {
  const left = held.has('ArrowLeft') || held.has('KeyA');
  const right = held.has('ArrowRight') || held.has('KeyD');
  const input: InputState = {
    fire: held.has('Space'),
    thrust: thrustHeld(),
    turn: (right ? 1 : 0) - (left ? 1 : 0)
  };
  const key = JSON.stringify(input);
  if (key !== sent) {
    sent = key;
    post({ input, type: 'input' });
  }
};
window.addEventListener('keydown', event => {
  if (event.ctrlKey || event.metaKey || event.altKey) {
    return;
  }
  if (event.code === 'KeyM') {
    if (!event.repeat) {
      sound.toggle();
    }
    return;
  }
  if (
    event.target === soundButton &&
    (event.code === 'Space' || event.code === 'Enter')
  ) {
    return;
  }
  if (!controls.has(event.code)) {
    return;
  }
  if (!event.repeat) {
    sound.unlock();
  }
  if (event.code === 'KeyG' && !event.repeat) {
    glowIndex = (glowIndex + 1) % glowLevels.length;
    return;
  }
  if (event.code === 'KeyT' && !event.repeat) {
    tunnel = !tunnel;
    return;
  }
  if (event.code === 'KeyR') {
    if (event.repeat) {
      return;
    }
    sound.reset();
    sparks.clear();
    previous = undefined;
    current = undefined;
    post({ seed: Date.now() % 100_000, type: 'restart' });
    return;
  }
  held.add(event.code);
  sendInput();
  if (event.code.startsWith('Arrow') || event.code === 'Space') {
    event.preventDefault();
  }
});
window.addEventListener('keyup', event => {
  held.delete(event.code);
  sendInput();
});
window.addEventListener('blur', () => {
  sound.reset();
  held.clear();
  sendInput();
});

// --- drawing ---

/** Each entity's index in the previous snapshot, by id */
const previousIndex = (frame: FrameMessage | undefined) => {
  const index = new Map<number, number>();
  if (frame) {
    for (let i = 0; i < frame.entities.length; i += STRIDE) {
      index.set(frame.entities[i + 1]!, i);
    }
  }
  return index;
};

let indexed: FrameMessage | undefined;
let index = new Map<number, number>();

const draw = () => {
  requestAnimationFrame(draw);
  if (!current) {
    trait.style.opacity = '0';
    castle.model.visible = false;
    ship.model.visible = false;
    actors.model.count = 0;
    banner.textContent = error ?? 'Starting the World…';
    render(scene, camera, glowLevels[glowIndex]!);
    return;
  }
  if (indexed !== previous) {
    indexed = previous;
    index = previousIndex(previous);
  }

  // How far we are into the next Frame: draw that far from the previous
  // snapshot towards the current one.
  const t = Math.min(1, (performance.now() - currentAt) / FRAME_MS);
  const { entities } = current;
  const old = previous?.entities;
  const now = current.time - (1 - t) * FRAME_MS;
  const seconds = now / 1000;
  sky.update(seconds, tunnel);
  sparks.update(now);
  const blastAge =
    current.explosionAt === null
      ? null
      : Math.max(0, now - current.explosionAt) / 1000;
  const untilLaunch =
    current.launchAt === null ? 0 : Math.max(0, current.launchAt - now);
  const shields = castle.update(
    current.rings,
    previous?.rings,
    t,
    seconds,
    blastAge,
    current.wave,
    Math.max(0, INTRO_MS - untilLaunch)
  );
  ship.model.visible = false;
  actors.model.count = 0;
  const wreckAge = current.wreck
    ? Math.max(0, now - current.wreck.time)
    : Infinity;
  if (current.wreck) {
    const wreck = { ...current.wreck };
    const last = previous?.wreck;
    if (last && last.time === wreck.time && wreckAge < BREAKUP_MS) {
      wreck.x = wrappedLerp(last.x, wreck.x, t, WIDTH);
      wreck.y = wrappedLerp(last.y, wreck.y, t, HEIGHT);
    }
    ship.wreck(wreck, wreckAge, current.lives > 0 && blastAge === null, actors);
  }
  if (current.charge) {
    const { angle, fireAt } = current.charge;
    drawCharge(actors, angle, Math.max(0, 1 - (fireAt - now) / CHARGE_MS));
  }
  for (let i = 0; i < entities.length; i += STRIDE) {
    const kind = entities[i]!;
    const id = entities[i + 1]!;
    let x = entities[i + 2]!;
    let y = entities[i + 3]!;
    let rotation = entities[i + 4]!;

    const j = index.get(id);
    const reset =
      kind === KIND.ship &&
      (current.lives !== previous?.lives || current.wave !== previous?.wave);
    if (!reset && old && j !== undefined) {
      x = wrappedLerp(old[j + 2]!, x, t, WIDTH);
      y = wrappedLerp(old[j + 3]!, y, t, HEIGHT);
      rotation = old[j + 4]! + (rotation - old[j + 4]!) * t;
    }
    if (kind === KIND.ship) {
      const bank = ship.update(x, y, rotation, untilLaunch, now);
      if (untilLaunch > 0) {
        continue;
      }
      drawShipEffects(
        actors,
        x,
        y,
        rotation,
        seconds,
        blastAge === null && thrustHeld(),
        current.invulnerable,
        bank
      );
    } else if (kind === KIND.bullet) {
      drawBullet(actors, x, y, rotation);
    } else if (kind === KIND.bolt) {
      drawBolt(actors, x, y, rotation, entities[i + 5]!);
    } else if (kind === KIND.mine || kind === KIND.homingMine) {
      drawMine(
        actors,
        x,
        y,
        rotation,
        entities[i + 5]!,
        kind === KIND.homingMine
      );
    }
  }
  actors.finish();
  score.textContent = String(current.score).padStart(5, '0');
  if (shownWave !== current.wave) {
    shownWave = current.wave;
    const { name } = castleForWave(shownWave);
    const style = styles[name];
    wave.textContent = String(shownWave).padStart(2, '0');
    castleName.textContent = name;
    trait.textContent = style.trait;
    document.documentElement.style.setProperty(
      '--accent',
      `hsl(${style.hues[2]} 100% 73%)`
    );
  }
  trait.style.opacity = String(
    Math.min(1, (INTRO_MS - untilLaunch) / 300, untilLaunch / 500)
  );
  lives.style.width = 3 * current.lives + 'em';
  lives.setAttribute('aria-label', current.lives + ' lives');
  shieldCount.textContent = String(shields);
  timing.textContent = current.frameMs.toFixed(2);
  banner.textContent =
    error ??
    (current.lives <= 0 && wreckAge >= BREAKUP_MS
      ? 'Game over. Press R to play again.'
      : blastAge !== null && blastAge >= 0.9
        ? 'Castle destroyed'
        : '');
  render(scene, camera, glowLevels[glowIndex]!);
};

requestAnimationFrame(draw);
