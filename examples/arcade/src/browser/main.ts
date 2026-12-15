/// <reference lib="dom" />
/**
 * The arcade page: starts the Worker that owns the World, sends it the
 * keyboard each time it changes, and draws each snapshot with Three.js.
 * The simulation is 2D; only the presentation is 3D.
 */
import {
  AmbientLight,
  Color,
  ConeGeometry,
  DirectionalLight,
  DynamicDrawUsage,
  InstancedMesh,
  Matrix4,
  MeshBasicMaterial,
  MeshStandardMaterial,
  Quaternion,
  Scene,
  SphereGeometry,
  Vector3,
  WebGLRenderer
} from 'three';

import {
  HEIGHT,
  WIDTH,
  forEachWrappedPosition,
  wrappedLerp
} from '../sim/arena';
import { FRAME_MS, type InputState } from '../sim/sim';
import { createCamera } from './camera';
import { createCastle } from './castle';
import { KIND, STRIDE, type FromWorker, type ToWorker } from './protocol';
import { createSky } from './sky';

// At a corner an entity can occupy all four corners at once.
const MAX_COPIES = 4;

type FrameMessage = Extract<FromWorker, { type: 'frame' }>;

const canvas = document.querySelector<HTMLCanvasElement>('#game')!;
const hud = document.querySelector<HTMLDivElement>('#hud')!;
const banner = document.querySelector<HTMLDivElement>('#banner')!;

const renderer = new WebGLRenderer({ antialias: true, canvas });
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));

const scene = new Scene();
scene.background = new Color(0x05_07_10);

const camera = createCamera();

scene.add(new AmbientLight(0xff_ff_ff, 0.35));
const sun = new DirectionalLight(0xff_f1_e0, 2.2);
sun.position.set(-600, 900, 300);
scene.add(sun);

const castle = createCastle();
scene.add(createSky(), castle.model);

const bullets = new InstancedMesh(
  new SphereGeometry(1, 6, 4),
  new MeshBasicMaterial({ color: 0xff_e0_66 }),
  512 * MAX_COPIES
);

// The cone points along +x, the direction a rotation of 0 faces.
const shipGeometry = new ConeGeometry(10, 30, 4);
shipGeometry.rotateZ(-Math.PI / 2);
const ship = new InstancedMesh(
  shipGeometry,
  new MeshStandardMaterial({
    color: 0x5c_d6_ff,
    emissive: 0x0a_30_40,
    flatShading: true
  }),
  MAX_COPIES
);
const meshes = [bullets, ship];
for (const mesh of meshes) {
  mesh.geometry.computeBoundingSphere();
  mesh.instanceMatrix.setUsage(DynamicDrawUsage);
  mesh.frustumCulled = false;
  mesh.count = 0;
  scene.add(mesh);
}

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
    ({ message: error } = message);
    return;
  }
  previous = current;
  current = message;
  currentAt = performance.now();
});
worker.addEventListener('error', event => {
  error = event.message;
});

// --- input ---

const held = new Set<string>();
let sent = '';
const sendInput = () => {
  const left = held.has('ArrowLeft') || held.has('KeyA');
  const right = held.has('ArrowRight') || held.has('KeyD');
  const input: InputState = {
    fire: held.has('Space'),
    thrust: held.has('ArrowUp') || held.has('KeyW'),
    turn: (right ? 1 : 0) - (left ? 1 : 0)
  };
  const key = JSON.stringify(input);
  if (key !== sent) {
    sent = key;
    post({ input, type: 'input' });
  }
};
window.addEventListener('keydown', event => {
  if (event.code === 'KeyR') {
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
  held.clear();
  sendInput();
});

// --- drawing ---

const matrix = new Matrix4();
const position = new Vector3();
const quaternion = new Quaternion();
const scale = new Vector3();
const up = new Vector3(0, 1, 0);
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

const drawWrapped = (
  mesh: InstancedMesh,
  x: number,
  y: number,
  size: number
) => {
  // The ship's tail and the enlarged bullets extend beyond their colliders.
  const radius = mesh.geometry.boundingSphere!.radius * size;
  scale.setScalar(size);
  forEachWrappedPosition(x, y, radius, (px, py) => {
    if (mesh.count >= mesh.instanceMatrix.count) {
      return;
    }
    position.set(px - WIDTH / 2, 0, py - HEIGHT / 2);
    matrix.compose(position, quaternion, scale);
    mesh.setMatrixAt(mesh.count++, matrix);
  });
};

const draw = () => {
  requestAnimationFrame(draw);
  if (!current) {
    banner.textContent = error ?? 'Starting the World…';
    renderer.render(scene, camera);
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
  const shields = castle.update(
    current.rings,
    previous?.rings,
    t,
    current.time
  );
  for (const mesh of meshes) {
    mesh.count = 0;
  }

  for (let i = 0; i < entities.length; i += STRIDE) {
    const kind = entities[i]!;
    const id = entities[i + 1]!;
    let x = entities[i + 2]!;
    let y = entities[i + 3]!;
    let rotation = entities[i + 4]!;
    const radius = entities[i + 5]!;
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
      quaternion.setFromAxisAngle(up, -rotation);
      drawWrapped(ship, x, y, 1);
    } else if (kind === KIND.bullet) {
      quaternion.identity();
      drawWrapped(bullets, x, y, radius * 1.5);
    }
  }
  for (const mesh of meshes) {
    if (mesh.count > 0) {
      mesh.instanceMatrix.addUpdateRange(0, mesh.count * 16);
      mesh.instanceMatrix.needsUpdate = true;
    }
  }

  hud.textContent =
    `score ${current.score}   lives ${current.lives}   wave ${current.wave}` +
    `   ·   shields ${shields}   Frame ${current.frameMs.toFixed(2)} ms`;
  banner.textContent =
    error ??
    (current.lives <= 0
      ? 'Game over. Press R to play again.'
      : current.rings.length === 0
        ? 'Castle destroyed'
        : '');
  renderer.render(scene, camera);
};

requestAnimationFrame(draw);
