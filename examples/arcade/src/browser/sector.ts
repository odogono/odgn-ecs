/// <reference lib="dom" />
import { Color } from 'three';

import {
  HEIGHT,
  SECTOR,
  WIDTH,
  displacement,
  wrap,
  wrappedLerp,
  type Position
} from '../sim/arena';
import { LAUNCH, TAU } from '../sim/castle';
import { BREAKUP_MS, type CastleState } from '../sim/sim';
import { castleForWave } from '../sim/waves';
import { styles } from './keep';
import { connections, linkColours } from './links';
import { KIND, STRIDE, type FromWorker } from './protocol';
import { hue, type Vectors } from './vectors';

type Frame = Extract<FromWorker, { type: 'frame' }>;

// The camera and the ship must interpolate on the same side of a seam.
export const screenPosition = (point: Position, focus?: Position) => {
  if (!focus) {
    return point;
  }
  const { x, y } = displacement(focus, point, SECTOR);
  return { x: x + WIDTH / 2, y: y + HEIGHT / 2 };
};

export const follow = (pilot: Position, frame: Frame, now: number) => {
  if (frame.launchAt !== null && frame.launchAt > now) {
    return LAUNCH;
  }
  if (frame.wreck) {
    const { respawn } = frame;
    if (!respawn || !frame.lives || frame.explosionAt !== null) {
      return pilot;
    }
    const t = Math.max(0, Math.min(1, (now - frame.wreck.time) / BREAKUP_MS));
    const ease = t * t * (3 - 2 * t);
    return {
      x: wrappedLerp(pilot.x, respawn.x, ease, SECTOR.width),
      y: wrappedLerp(pilot.y, respawn.y, ease, SECTOR.height)
    };
  }
  const v = frame.velocity!;
  const lead = 0.16 * Math.min(1, (now - (frame.launchAt ?? 0)) / 500);
  return {
    x: wrap(pilot.x + lead * v.x, SECTOR.width),
    y: wrap(pilot.y + lead * v.y, SECTOR.height)
  };
};

const tint = new Color();
const colour = (castle: CastleState) =>
  castle.feed
    ? tint.setHex(linkColours[castle.feed.kind])
    : castle.role === 'fortress'
      ? tint.setHex(0xff_ce_64)
      : hue(tint, styles[castleForWave(castle.variant).name].hues[2], 0.68);

// A matching pair of chevrons points to a core once it leaves the viewport.
export const bearing = (
  vectors: Vectors,
  core: CastleState,
  x: number,
  y: number
) => {
  if (Math.abs(x) < WIDTH / 2 && Math.abs(y) < HEIGHT / 2) {
    return;
  }
  // Keep bearings clear of the HUD and the radar in the lower left.
  let k = Math.min(
    (WIDTH / 2 - 38) / Math.abs(x),
    (HEIGHT / 2 - (y < 0 ? 120 : 48)) / Math.abs(y)
  );
  if (x * k < -550 && y * k > 200) {
    k = Math.min(550 / -x, 200 / y);
  }
  const length = Math.hypot(x, y);
  const dx = x / length,
    dy = y / length;
  const color = colour(core);
  for (let i = 0; i < 2; i++) {
    const u = x * k - i * 10 * dx,
      v = y * k - i * 10 * dy;
    for (const side of [-1, 1]) {
      vectors.line(
        u,
        v,
        u - 10 * dx - side * 9 * dy,
        v - 10 * dy + side * 9 * dx,
        color,
        3,
        1 - i * 0.5
      );
    }
  }
};

export const createRadar = (canvas: HTMLCanvasElement) => {
  const ctx = canvas.getContext('2d')!;
  ctx.translate(192, 192);
  ctx.scale(2, 2);
  const circle = (
    x: number,
    y: number,
    r: number,
    color: string,
    width: number
  ) => {
    ctx.beginPath();
    ctx.arc(x, y, r, 0, TAU);
    ctx.strokeStyle = color;
    ctx.lineWidth = width;
    ctx.stroke();
  };
  const draw = (frame: Frame, pilot: Position, heading: number) => {
    ctx.clearRect(-96, -96, 192, 192);
    circle(0, 0, 85, '#52caff99', 1.5);
    ctx.fillStyle = '#02061bcb';
    ctx.fill();
    circle(0, 0, 79, '#4799db66', 0.7);
    circle(0, 0, 47, '#3484be88', 1);
    for (let i = 0; i < 32; i++) {
      const a = (i * TAU) / 32;
      const x = Math.cos(a),
        y = Math.sin(a);
      const major = i % 8 === 0;
      ctx.strokeStyle = major ? '#93f4ff' : '#4782bf';
      ctx.lineWidth = major ? 2 : 1;
      ctx.beginPath();
      ctx.moveTo(x * 82, y * 82);
      ctx.lineTo(x * (major ? 91 : 85), y * (major ? 91 : 85));
      ctx.stroke();
    }
    // Compress the outer reaches to keep close threats distinct.
    const plot = (point: Position) => {
      const d = displacement(pilot, point, SECTOR);
      const r = Math.hypot(d.x, d.y);
      const k =
        (74 * Math.asinh(r / 280)) /
        (Math.asinh(Math.hypot(SECTOR.width, SECTOR.height) / 560) *
          Math.max(1, r));
      return { x: d.x * k, y: d.y * k };
    };
    // Sample along the actual wrapped path, breaking the trace at the
    // radar seam. Distance compression bends these lines near the ship.
    for (const { colour, delta, source } of connections(frame.castles)) {
      ctx.strokeStyle = tint.setHex(colour).getStyle();
      ctx.lineWidth = 1.4;
      ctx.globalAlpha = 0.7;
      ctx.beginPath();
      let last = plot(source);
      ctx.moveTo(last.x, last.y);
      for (let i = 1; i <= 32; i++) {
        const p = plot({
          x: wrap(source.x + (delta.x * i) / 32, SECTOR.width),
          y: wrap(source.y + (delta.y * i) / 32, SECTOR.height)
        });
        if (Math.hypot(p.x - last.x, p.y - last.y) > 12) {
          ctx.moveTo(p.x, p.y);
        } else {
          ctx.lineTo(p.x, p.y);
        }
        last = p;
      }
      ctx.stroke();
      ctx.globalAlpha = 1;
    }
    for (const core of frame.castles) {
      if (core.explosionAt !== undefined) {
        continue;
      }
      const { x, y } = plot(core);
      const color = colour(core).getStyle();
      ctx.shadowColor = color;
      ctx.shadowBlur = 9;
      if (core.role === 'satellite') {
        ctx.strokeStyle = color;
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.moveTo(x, y - 6);
        ctx.lineTo(x + 6, y);
        ctx.lineTo(x, y + 6);
        ctx.lineTo(x - 6, y);
        ctx.closePath();
        ctx.stroke();
      } else {
        circle(x, y, 7, color, 1.8);
        circle(x, y, 3, color, 2);
        if (core.role === 'fortress') {
          circle(x, y, 11, color, 1.4);
        }
      }
    }
    ctx.shadowBlur = 0;
    const { entities } = frame;
    for (let i = 0; i < entities.length; i += STRIDE) {
      const kind = entities[i];
      if (
        kind !== KIND.mine &&
        kind !== KIND.homingMine &&
        kind !== KIND.sentry
      ) {
        continue;
      }
      const { x, y } = plot({ x: entities[i + 2]!, y: entities[i + 3]! });
      ctx.fillStyle = kind === KIND.sentry ? '#ff9749' : '#daff5c';
      ctx.fillRect(x - 2, y - 2, 4, 4);
    }
    // The ship can coast sideways. Show travel independently of heading.
    if (frame.velocity && !frame.wreck) {
      const { x, y } = frame.velocity;
      ctx.beginPath();
      ctx.moveTo(0, 0);
      ctx.lineTo(x * 0.075, y * 0.075);
      ctx.strokeStyle = '#4bdcff';
      ctx.lineWidth = 1.5;
      ctx.stroke();
    }
    ctx.save();
    ctx.rotate(heading);
    ctx.strokeStyle = '#c4ffff';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(8, 0);
    ctx.lineTo(-6, 5);
    ctx.lineTo(-3, 0);
    ctx.lineTo(-6, -5);
    ctx.closePath();
    ctx.stroke();
    ctx.restore();
  };
  return { canvas, draw };
};
