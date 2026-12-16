/// <reference lib="webworker" />
/**
 * Runs the arcade World in a Web Worker on in-memory sqlite-wasm, as a Local
 * World does (Hero World ADR 0023), so Frames never block rendering. It runs Frames at
 * a fixed 60 a second of real time and posts a snapshot after each batch.
 */
import {
  FRAME_MS,
  createSim,
  type ArcadeCue,
  type ArcadeImpact,
  type InputState,
  type Practice,
  type Sim
} from '../sim/sim';
import { DEMO_SEED, demoInput } from './demo';
import { KIND, STRIDE, type FromWorker, type ToWorker } from './protocol';

/** Never run more than this many Frames to catch up, so a stall can't spiral */
const MAX_CATCH_UP = 5;

const scope = globalThis as unknown as DedicatedWorkerGlobalScope;
const send = (message: FromWorker, transfer: Transferable[] = []) =>
  scope.postMessage(message, transfer);

let sim: Sim | undefined;
let demo = false;
let sector = false;
let frame = 0;
let input: InputState = { fire: false, thrust: false, turn: 0 };
let last = performance.now();
let owed = 0;
const recent: number[] = [];
const cues: ArcadeCue[] = [];
const impacts: ArcadeImpact[] = [];

const start = async (practice: Practice | undefined) => {
  const old = sim;
  sim = undefined;
  await old?.world.close();
  sim = await createSim({
    dbType: 'wasm',
    onCue: cue => cues.push(cue),
    onImpact: impact => impacts.push(impact),
    practice,
    scenario: sector ? 'sector' : 'castle',
    seed: demo ? DEMO_SEED : Date.now() % 100_000
  });
  last = performance.now();
  owed = 0;
};

const post = (current: Sim) => {
  const snap = current.snapshot();
  const entities = new Float32Array(snap.entities.length * STRIDE);
  snap.entities.forEach((e, i) => {
    entities.set(
      [
        e.homing ? KIND.homingMine : KIND[e.kind],
        e.id,
        e.x,
        e.y,
        e.rotation,
        e.radius,
        e.hp ?? 0,
        e.kind === 'debris'
          ? e.expiresAt!
          : e.kind === 'hunter' || e.kind === 'sentry'
            ? (e.fireAt ?? 0)
            : 0
      ],
      i * STRIDE
    );
  });
  const sorted = [...recent].sort((a, b) => a - b);
  send(
    {
      castles: snap.castles ?? [],
      combo: snap.combo,
      corePoints: snap.corePoints,
      cues: cues.splice(0),
      entities,
      explosionAt: snap.explosionAt ?? null,
      frameMs: sorted[Math.floor(sorted.length / 2)] ?? 0,
      impacts: impacts.splice(0),
      invulnerable: !!snap.invulnerable,
      launchAt: snap.launchAt ?? null,
      lives: snap.lives,
      powerUp: snap.powerUp,
      respawn: snap.respawn,
      score: snap.score,

      thrust: input.thrust,
      time: snap.time,
      type: 'frame',
      velocity: snap.velocity,
      wave: snap.wave,
      wreck: snap.wreck
    },
    [entities.buffer]
  );
};

const pump = () => {
  const current = sim;
  if (!current) {
    return;
  }
  const now = performance.now();
  owed = Math.min(owed + (now - last), FRAME_MS * MAX_CATCH_UP);
  last = now;
  if (owed < FRAME_MS) {
    return;
  }
  try {
    while (owed >= FRAME_MS) {
      owed -= FRAME_MS;
      if (demo) {
        input = demoInput(frame++);
      }
      recent.push(current.frame(input).total);
      if (recent.length > 60) {
        recent.shift();
      }
    }
    post(current);
  } catch (error) {
    send({
      message: error instanceof Error ? error.message : String(error),
      type: 'error'
    });
  }
};

scope.addEventListener('message', (event: MessageEvent<ToWorker>) => {
  const message = event.data;
  if (message.type === 'input') {
    ({ input } = message);
  } else {
    demo = message.demo;
    sector = message.sector;
    void start(message.practice).catch(report);
  }
});

setInterval(pump, 4);
const report = (error: unknown) =>
  send({
    message: error instanceof Error ? error.message : String(error),
    type: 'error'
  });
