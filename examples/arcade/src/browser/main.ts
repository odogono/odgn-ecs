/// <reference lib="dom" />
/**
 * The arcade page: starts the Worker that owns the World, sends it the
 * keyboard each time it changes, and draws each snapshot with Three.js.
 * The simulation is 2D; only the presentation is 3D.
 */
import { Color, Scene, WebGLRenderer } from 'three';

import {
  CLASSIC,
  HEIGHT,
  SECTOR,
  WIDTH,
  forEachWrappedPosition,
  wrappedLerp
} from '../sim/arena';
import {
  CHARGE_MS,
  CORE_SHIELD_MS,
  FLIGHT_MS,
  INTRO_MS,
  LAUNCH,
  coreRadius
} from '../sim/castle';
import { HUNTER_LOCK_MS } from '../sim/hunters';
import { CHAIN_MS, POWERS, POWER_MS, type Power } from '../sim/rewards';
import { LOCK_MS } from '../sim/sentries';
import {
  BREAKUP_MS,
  FRAME_MS,
  type InputState,
  type Practice
} from '../sim/sim';
import { castleForWave } from '../sim/waves';
import { createCabinet } from './cabinet';
import { createCamera } from './camera';
import { createCastle, createShowcase } from './castle';
import { DEMO_MS } from './demo';
import { createGlow } from './glow';
import { styles } from './keep';
import { createLinks } from './links';
import {
  DEADLINE,
  KIND,
  STRIDE,
  type FromWorker,
  type ToWorker
} from './protocol';
import { bearing, createRadar, follow, screenPosition } from './sector';
import { createShip } from './ship';
import { createSky } from './sky';
import { createSound } from './sound';
import { createSparks } from './sparks';
import {
  POWER_COLORS,
  createVectors,
  drawBolt,
  drawBullet,
  drawCharge,
  drawDebris,
  drawDrone,
  drawHunter,
  drawMine,
  drawPickup,
  drawProtection,
  drawSentry,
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
// Keep each model paired with its core through the explosion, even when
// the first core disappears from the next snapshot.
const castles = [createCastle(), createCastle(), createCastle()];
const slots = new Map<number, number>();
const radar = createRadar(document.querySelector<HTMLCanvasElement>('#radar')!);
const stageLabel = document.querySelector('#stage-label')!;
let sector = false;
let practice: Practice | undefined;
const linkPanel = document.querySelector<HTMLElement>('#links')!;
const coreHealth = document.querySelector('#core-health')!;
const repairLabel = document.querySelector('#repair-link')!;
const mineLabel = document.querySelector('#mine-link')!;
const showcase = createShowcase();
const sky = createSky();
const sparks = createSparks();
const links = createLinks();
const actors = createVectors(2048, 110);
const ship = createShip(camera.position.y, actors.model.position.y);
scene.add(
  sky.model,
  links.model,
  showcase.model,
  ...castles.map(c => c.model),
  sparks.model,
  ship.model,
  actors.model
);
const glowLevels = [1.5, 2.5, 0];
let glowIndex = 0;
let tunnel = !window.matchMedia('(prefers-reduced-motion: reduce)').matches;
const score = document.querySelector('#score')!;
const combo = document.querySelector<HTMLElement>('#combo')!;
const power = document.querySelector<HTMLElement>('#power')!;
const powerNames = { rapid: 'Rapid fire', shield: 'Shield', twin: 'Twin shot' };
const powerKinds = new Map<number, Power>(
  POWERS.map(kind => [KIND[kind], kind])
);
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

// Fit the fixed 16:9 viewport inside the window.
const field = document.querySelector<HTMLElement>('#field')!;
const resize = new ResizeObserver(([entry]) => {
  const { height, width } = entry!.contentRect;
  const fit = Math.min(width / WIDTH, height / HEIGHT);
  field.style.width = WIDTH * fit + 'px';
  renderer.setSize(WIDTH * fit, HEIGHT * fit);
});
resize.observe(document.querySelector('#arena')!);

// --- the World, in its Worker ---

let worker: Worker | undefined;
let previous: FrameMessage | undefined;
let current: FrameMessage | undefined;
let currentAt = 0;
let error: string | undefined;

const receive = (event: MessageEvent<FromWorker>) => {
  if (event.target !== worker) {
    return;
  }
  const message = event.data;
  if (message.type === 'error') {
    sound.reset();
    ({ message: error } = message);
    return;
  }
  if (cabinet.mode === 'play') {
    sound.frame(message, current, thrustHeld());
  }
  const ended =
    message.lives <= 0 &&
    message.wreck &&
    message.time - message.wreck.time >= BREAKUP_MS;
  if (ended || (cabinet.mode === 'demo' && message.time >= DEMO_MS)) {
    cabinet.finish(message.score, message.wave);
    return;
  }
  sparks.add(message.impacts);
  previous = current;
  current = message;
  currentAt = performance.now();
};

// --- input ---

const controls = new Set([
  'ArrowLeft',
  'ArrowRight',
  'ArrowUp',
  'KeyA',
  'KeyD',
  'KeyW',
  'KeyT',
  'KeyG',
  'Space'
]);
const held = new Set<string>();
const thrustHeld = () => held.has('ArrowUp') || held.has('KeyW');
let sent = '';
const cabinet = createCabinet((mode, useSector, practiceRun) => {
  practice = practiceRun;
  linkPanel.hidden = true;
  sector = useSector;
  links.model.count = 0;
  radar.canvas.hidden = true;
  shownWave = 0;
  slots.clear();
  actors.visit = sector
    ? (x, y, _r, visit) => visit(x, y)
    : forEachWrappedPosition;
  worker?.terminate();
  worker = undefined;
  held.clear();
  sent = '';
  previous = current = undefined;
  error = undefined;
  sparks.clear();
  if (mode !== 'entry' && mode !== 'over') {
    sound.reset();
  }
  if (mode !== 'play' && mode !== 'demo') {
    return;
  }
  if (mode === 'play') {
    sound.unlock();
  }
  field.classList.add('loading');
  worker = new Worker('./worker.js', { type: 'module' });
  worker.addEventListener('message', receive);
  worker.addEventListener('error', event => {
    if (event.target === worker) {
      sound.reset();
      error = event.message;
    }
  });
  worker.postMessage({
    demo: mode === 'demo',
    practice,
    sector,
    type: 'start'
  } satisfies ToWorker);
});
const sendInput = () => {
  if (cabinet.mode !== 'play') {
    return;
  }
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
    worker?.postMessage({ input, type: 'input' } satisfies ToWorker);
  }
};
window.addEventListener('keydown', event => {
  if (event.ctrlKey || event.metaKey || event.altKey) {
    return;
  }
  if (cabinet.key(event)) {
    return;
  }
  if (event.code === 'KeyM') {
    if (!event.repeat) {
      sound.toggle();
    }
    return;
  }
  if (!controls.has(event.code)) {
    return;
  }
  if (!event.repeat && cabinet.mode === 'play') {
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
  if (cabinet.mode !== 'play') {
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
  showcase.model.visible = cabinet.mode === 'title';
  if (!current) {
    const seconds = performance.now() / 1000;
    sky.update(seconds, tunnel);
    if (showcase.model.visible) {
      showcase.update(seconds);
    }
    trait.style.opacity = '0';
    for (const castle of castles) {
      castle.model.visible = false;
    }
    ship.model.visible = false;
    actors.model.count = 0;
    banner.textContent = error ?? '';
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
  const { entities, lives: lifeCount, wave: waveNumber } = current;
  const old = previous?.entities;
  const now = current.time - (1 - t) * FRAME_MS;
  const seconds = now / 1000;
  const arena = sector ? SECTOR : CLASSIC;
  const blastAge =
    current.explosionAt === null
      ? null
      : Math.max(0, now - current.explosionAt) / 1000;
  const untilLaunch =
    current.launchAt === null ? 0 : Math.max(0, current.launchAt - now);
  const wreck = current.wreck ? { ...current.wreck } : undefined;
  const wreckAge = wreck ? Math.max(0, now - wreck.time) : Infinity;
  const last = previous?.wreck;
  if (wreck && last && last.time === wreck.time) {
    wreck.x = wrappedLerp(last.x, wreck.x, t, arena.width);
    wreck.y = wrappedLerp(last.y, wreck.y, t, arena.height);
  }
  const entityAt = (i: number) => {
    const kind = entities[i]!;
    let x = entities[i + 2]!,
      y = entities[i + 3]!,
      rotation = entities[i + 4]!;
    const j = index.get(entities[i + 1]!);
    const reset = kind === KIND.ship && lifeCount !== previous?.lives;
    if (!reset && old && j !== undefined && previous?.wave === waveNumber) {
      x = wrappedLerp(old[j + 2]!, x, t, arena.width);
      y = wrappedLerp(old[j + 3]!, y, t, arena.height);
      if (kind !== KIND.sentry) {
        rotation = old[j + 4]! + (rotation - old[j + 4]!) * t;
      }
    }
    return { rotation, x, y };
  };
  const shipIndex = entities.findIndex(
    (kind, i) => i % STRIDE === 0 && kind === KIND.ship
  );
  const pilot =
    shipIndex >= 0
      ? entityAt(shipIndex)
      : (wreck ?? { ...LAUNCH, rotation: 0 });
  const view = sector ? follow(pilot, current, now) : undefined;
  const focus = view?.focus;
  sky.update(seconds, tunnel, focus);
  if (focus) {
    links.update(
      current.castles,
      focus,
      seconds,
      Math.min(1, (FLIGHT_MS - untilLaunch) / 420)
    );
  }
  sparks.update(now, focus);
  ship.model.visible = false;
  actors.model.count = 0;
  for (const castle of castles) {
    castle.model.visible = false;
  }
  let shields = 0;
  const remaining = current.castles.filter(c => c.explosionAt === undefined);
  if (shownWave !== waveNumber) {
    slots.clear();
  }
  for (const state of current.castles) {
    if (!slots.has(state.id)) {
      slots.set(state.id, slots.size);
    }
    const castle = castles[slots.get(state.id)!]!;
    const point = screenPosition(state, focus);
    const x = point.x - WIDTH / 2,
      y = point.y - HEIGHT / 2;
    castle.model.position.set(x, 0, y);
    const prior =
      previous?.wave === waveNumber
        ? previous.castles.find(c => c.id === state.id)
        : undefined;
    const age =
      state.explosionAt === undefined
        ? null
        : Math.max(0, now - state.explosionAt) / 1000;
    shields += castle.update(
      state.rings,
      prior?.rings,
      t,
      seconds,
      age,
      state.variant,
      coreRadius(state.role),
      Math.max(0, INTRO_MS - untilLaunch),
      remaining.length > 0
    );
    if (state.armour && state.armour.shieldUntil > now) {
      const pulse = Math.min(
        1,
        (state.armour.shieldUntil - now) / CORE_SHIELD_MS
      );
      drawProtection(
        actors,
        x,
        y,
        seconds * 2,
        coreRadius(state.role) + 7,
        Math.min(1, pulse * 4),
        0xff_ca_50
      );
    }
    if (state.charge) {
      const { angle, fireAt } = state.charge;
      drawCharge(
        actors,
        angle,
        Math.max(0, 1 - (fireAt - now) / CHARGE_MS),
        x,
        y,
        coreRadius(state.role)
      );
    }
    if (sector && age === null && untilLaunch === 0) {
      bearing(actors, state, x, y);
    }
  }
  if (wreck) {
    const home = screenPosition(current.respawn ?? LAUNCH, focus);
    ship.wreck(
      { ...wreck, ...screenPosition(wreck, focus) },
      wreckAge,
      current.lives > 0 && blastAge === null,
      actors,
      home
    );
  }
  radar.canvas.hidden = !sector || untilLaunch > FLIGHT_MS;
  if (view && !radar.canvas.hidden) {
    radar.draw(current, view.radar, pilot.rotation);
  }
  for (let i = 0; i < entities.length; i += STRIDE) {
    const kind = entities[i]!;
    const point = i === shipIndex ? pilot : entityAt(i);
    const { x, y } = screenPosition(point, focus);
    const { rotation } = point;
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
        blastAge === null &&
          (cabinet.mode === 'demo' ? current.thrust : thrustHeld()),
        current.invulnerable,
        bank,
        current.powerUp?.kind === 'shield' && blastAge === null
      );
    } else if (kind === KIND.debris) {
      drawDebris(
        actors,
        x,
        y,
        rotation,
        entities[i + 5]!,
        entities[i + DEADLINE]! - now
      );
    } else if (kind === KIND.drone) {
      drawDrone(actors, x, y, rotation, seconds, entities[i + 1]!);
    } else if (kind === KIND.hunter) {
      const fireAt = entities[i + DEADLINE]!;
      if (untilLaunch < FLIGHT_MS) {
        drawHunter(
          actors,
          x,
          y,
          rotation,
          seconds,
          fireAt ? Math.max(0, 1 - (fireAt - now) / HUNTER_LOCK_MS) : 0,
          Math.min(1, (FLIGHT_MS - untilLaunch) / 400)
        );
      }
    } else if (kind === KIND.sentry) {
      const fireAt = entities[i + DEADLINE]!;
      drawSentry(
        actors,
        x,
        y,
        rotation,
        entities[i + 6]!,
        fireAt ? Math.max(0, Math.min(1, 1 - (fireAt - now) / LOCK_MS)) : 0,
        Math.min(1, Math.max(0, (FLIGHT_MS - untilLaunch) / 400))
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
    } else {
      const pickup = powerKinds.get(kind);
      if (pickup) {
        drawPickup(actors, x, y, rotation, pickup);
      }
    }
  }
  actors.finish();
  score.textContent = String(current.score).padStart(5, '0');
  const chain = current.combo;
  combo.textContent = chain
    ? '×' + chain.multiplier + ' chain'
    : current.corePoints
      ? 'Core +' + current.corePoints
      : '';
  combo.style.setProperty(
    '--fraction',
    String(chain ? Math.min(1, (chain.expiresAt - now) / CHAIN_MS) : 0)
  );
  const active = current.powerUp;
  power.hidden = !active || untilLaunch > 0 || blastAge !== null;
  if (active && !power.hidden) {
    const remaining = active.expiresAt - now;
    power.textContent =
      powerNames[active.kind] + ' ' + (remaining / 1000).toFixed(1) + 's';
    power.style.color = '#' + POWER_COLORS[active.kind].toString(16);
    power.style.setProperty(
      '--fraction',
      String(Math.min(1, remaining / POWER_MS[active.kind]))
    );
  }
  if (shownWave !== current.wave) {
    // Reveal the HUD in the same draw that replaces the previous mode’s labels.
    field.classList.remove('loading');
    shownWave = current.wave;
    const { name } = castleForWave(shownWave);
    const style = styles[name];
    wave.textContent = String(shownWave).padStart(2, '0');
    stageLabel.textContent = practice ? 'PRACTICE' : sector ? 'SECTOR' : 'WAVE';
    castleName.textContent = name;
    trait.textContent = sector
      ? remaining.some(c => c.role === 'fortress')
        ? 'Destroy satellites to cut fortress power'
        : 'Find and destroy both castles'
      : style.trait;
    document.documentElement.style.setProperty(
      '--accent',
      `hsl(${style.hues[2]} 100% 73%)`
    );
  }
  if (sector) {
    const fortress = remaining.find(c => c.role === 'fortress');
    linkPanel.hidden = !fortress;
    if (fortress) {
      const count = remaining.filter(c => c.feed).length;
      const hp = fortress.armour!.hp;
      coreHealth.textContent = 'Core ' + '◆'.repeat(hp) + '◇'.repeat(3 - hp);
      coreHealth.setAttribute('aria-label', hp + ' core hits remaining');
      castleName.textContent = count
        ? 'Fortress · ' + count + (count === 1 ? ' link' : ' links')
        : 'Fortress · 0 links';
      repairLabel.classList.toggle(
        'offline',
        !remaining.some(c => c.feed?.kind === 'repair')
      );
      mineLabel.classList.toggle(
        'offline',
        !remaining.some(c => c.feed?.kind === 'mines')
      );
    } else {
      castleName.textContent =
        remaining.length === 0
          ? 'Clear'
          : remaining[0]!.role === 'satellite'
            ? remaining.length === 1
              ? '1 satellite'
              : '2 satellites'
            : remaining.length === 1
              ? castleForWave(remaining[0]!.variant).name + ' · 1 left'
              : remaining.length + ' castles';
    }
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
    (blastAge !== null && blastAge >= 0.9
      ? sector
        ? 'Sector clear'
        : 'Castle destroyed'
      : '');
  render(scene, camera, glowLevels[glowIndex]!);
};

requestAnimationFrame(draw);
