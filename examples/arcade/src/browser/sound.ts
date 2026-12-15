/// <reference lib="dom" />
import { WIDTH } from '../sim/arena';
import { CASTLE, INTRO_MS, LAUNCH, RINGS, SHIELD_WIDTH } from '../sim/castle';
import { BREAKUP_MS } from '../sim/sim';
import { SAMPLE_RATE, renderEffect, type Effect } from './effects';
import type { FromWorker } from './protocol';

type Frame = Extract<FromWorker, { type: 'frame' }>;

const createMixer = (context: AudioContext) => {
  const master = context.createGain();
  master.gain.value = 0.6;
  const limiter = context.createDynamicsCompressor();
  limiter.threshold.value = -10;
  limiter.knee.value = 6;
  limiter.ratio.value = 8;
  limiter.release.value = 0.16;
  master.connect(limiter).connect(context.destination);
  const buffers = new Map<Effect, AudioBuffer>();
  const active = new Set<AudioBufferSourceNode>();
  const play = (
    effect: Effect,
    {
      delay = 0,
      offset = 0,
      rate = 1,
      x = WIDTH / 2
    }: { delay?: number; offset?: number; rate?: number; x?: number } = {}
  ) => {
    let buffer = buffers.get(effect);
    if (!buffer) {
      const samples = renderEffect(effect);
      buffer = context.createBuffer(1, samples.length, SAMPLE_RATE);
      buffer.getChannelData(0).set(samples);
      buffers.set(effect, buffer);
    }
    const source = context.createBufferSource();
    source.buffer = buffer;
    source.playbackRate.value = rate;
    source.loop = effect === 'engine';
    const pan = context.createStereoPanner();
    pan.pan.value = (x / WIDTH - 0.5) * 1.15;
    const gain = context.createGain();
    source.connect(pan).connect(gain).connect(master);
    active.add(source);
    source.onended = () => {
      active.delete(source);
      gain.disconnect();
    };
    const now = context.currentTime;
    if (source.loop || offset > 0) {
      gain.gain.setValueAtTime(0, now);
      gain.gain.linearRampToValueAtTime(1, now + 0.04);
    }
    source.start(now + delay, offset);
    return () => {
      const end = context.currentTime + 0.07;
      gain.gain.cancelScheduledValues(context.currentTime);
      gain.gain.setValueAtTime(gain.gain.value, context.currentTime);
      gain.gain.linearRampToValueAtTime(0, end);
      source.stop(end);
    };
  };
  let release: (() => void) | undefined;
  let intro: number | null = null;
  let lastBounce = -Infinity;
  const reset = () => {
    for (const source of active) {
      source.stop();
    }
    active.clear();
    release = undefined;
    intro = null;
    lastBounce = -Infinity;
  };
  const frame = (
    current: Frame,
    previous: Frame | undefined,
    thrust: boolean
  ) => {
    const { explosionAt, launchAt, lives, time } = current;
    if (launchAt !== null && time < launchAt && launchAt !== intro) {
      // Unlocking halfway through a wave entrance should join it in progress.
      play('intro', {
        offset: Math.max(0, INTRO_MS - (launchAt - time)) / 1000
      });
      intro = launchAt;
    }
    const powered =
      thrust &&
      !current.wreck &&
      lives > 0 &&
      launchAt !== null &&
      time >= launchAt;
    if (powered && !release) {
      release = play('engine');
    } else if (!powered && release) {
      release();
      release = undefined;
    }
    // When several Frames arrive together, preserve the spacing between
    // a shot and its impact instead of stacking both attacks on one sample.
    const first = Math.min(
      current.cues[0]?.time ?? time,
      current.impacts[0]?.time ?? time
    );
    for (const cue of current.cues) {
      play(cue.kind, { delay: (cue.time - first) / 1000, x: cue.x });
    }
    for (const hit of current.impacts) {
      if (hit.kind === 'rebound') {
        if (hit.time - lastBounce < 100) {
          continue;
        }
        lastBounce = hit.time;
      }
      let rate = 1;
      if (hit.kind === 'hit' || hit.kind === 'break') {
        // A rising major triad as the player breaches deeper rings.
        const radius = Math.hypot(hit.x - CASTLE.x, hit.y - CASTLE.y);
        const ring = RINGS.findIndex(
          shape => radius <= shape.radius + SHIELD_WIDTH / 2 + 0.01
        );
        rate = [1.5, 1.25, 1][ring] ?? 1;
      }
      play(hit.kind, { delay: (hit.time - first) / 1000, rate, x: hit.x });
    }
    if (explosionAt !== null && previous?.explosionAt !== explosionAt) {
      play('castle');
    }
    if (current.wreck && explosionAt === null) {
      const end = current.wreck.time + BREAKUP_MS;
      if (time >= end && previous && previous.time < end) {
        if (lives > 0) {
          play('respawn', { x: LAUNCH.x });
        } else {
          play('gameOver');
        }
      }
    }
  };
  return { frame, reset };
};

const preference = 'afterglow-muted';
export const createSound = (button: HTMLButtonElement) => {
  let muted = false;
  try {
    muted = localStorage.getItem(preference) === '1';
  } catch {
    /* Storage can be disabled. */
  }
  let context: AudioContext | undefined;
  let mixer: ReturnType<typeof createMixer> | undefined;
  const label = () => {
    button.textContent = muted
      ? 'M unmute'
      : mixer
        ? 'M mute'
        : 'M enable sound';
  };
  label();
  const unlock = () => {
    if (muted || button.disabled || context?.state === 'running') {
      return;
    }
    try {
      context ??= new AudioContext();
      mixer ??= createMixer(context);
      if (context.state !== 'running') {
        void context.resume().catch(() => mixer?.reset());
      }
      label();
    } catch {
      button.disabled = true;
      button.textContent = 'Sound unavailable';
    }
  };
  const toggle = () => {
    muted = !muted && !!mixer;
    if (muted) {
      mixer?.reset();
    } else {
      unlock();
    }
    try {
      localStorage.setItem(preference, muted ? '1' : '0');
    } catch {
      /* Keep the session setting. */
    }
    if (!button.disabled) {
      label();
    }
  };
  button.addEventListener('click', () => {
    toggle();
    button.blur();
  });
  const reset = () => mixer?.reset();
  document.addEventListener('visibilitychange', reset);
  return {
    frame: (current: Frame, previous: Frame | undefined, thrust: boolean) => {
      if (!muted && !document.hidden && context?.state === 'running') {
        mixer?.frame(current, previous, thrust);
      }
    },
    reset,
    toggle,
    unlock
  };
};
