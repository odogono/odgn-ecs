import { SECTOR, displacement, wrap, type Position } from '../sim/arena';
import { TAU, outerRadius } from '../sim/castle';
import type { CastleState } from '../sim/sim';
import { createVectors } from './vectors';

export const linkColours = { mines: 0xd8_7b_ff, repair: 0x53_ff_ad };

export const connections = (castles: CastleState[]) =>
  castles.flatMap(source => {
    const { feed } = source;
    if (!feed) {
      return [];
    }
    const target = castles.find(c => c.id === feed.target);
    if (!target) {
      return [];
    }
    return [
      {
        colour: linkColours[feed.kind],
        delta: displacement(source, target, SECTOR),
        source,
        target
      }
    ];
  });

type Connection = ReturnType<typeof connections>[number];

// Project the nearest copy of the whole segment. Projecting the ends
// separately would draw a false beam across the far side of the sector.
export const linkOrigin = ({ delta, source }: Connection, focus: Position) => {
  const mid = displacement(
    focus,
    {
      x: wrap(source.x + delta.x / 2, SECTOR.width),
      y: wrap(source.y + delta.y / 2, SECTOR.height)
    },
    SECTOR
  );
  return { x: mid.x - delta.x / 2, y: mid.y - delta.y / 2 };
};

export const createLinks = () => {
  const { finish, line, model } = createVectors(1200, -10);
  const draw = (
    connection: Connection,
    focus: Position,
    time: number,
    strength: number
  ) => {
    const { colour, delta, source, target } = connection;
    const start = linkOrigin(connection, focus);
    const distance = Math.hypot(delta.x, delta.y);
    const dx = delta.x / distance,
      dy = delta.y / distance;
    const a = outerRadius(source.role) + 22,
      b = distance - outerRadius(target.role) - 22;
    const stroke = (
      u: number,
      v: number,
      x: number,
      y: number,
      width: number,
      brightness: number,
      color = colour
    ) => {
      line(
        start.x + u * dx - v * dy,
        start.y + u * dy + v * dx,
        start.x + x * dx - y * dy,
        start.y + x * dy + y * dx,
        color,
        width,
        strength * brightness
      );
    };
    // Two oscillating filaments and travelling packets point into the keep.
    stroke(a, 0, b, 0, 2, 0.35);
    for (const side of [-1, 1]) {
      let y = 0;
      for (let u = a; u < b; u += 12) {
        const end = Math.min(u + 12, b);
        const v =
          side *
          7 *
          Math.sin(((end - a) * TAU) / 160 - time * 5) *
          Math.min(1, (end - a) / 32, (b - end) / 32);
        stroke(u, y, end, v, 1.6, 0.4);
        y = v;
      }
      for (const end of [a, b]) {
        stroke(end - 13, 0, end, side * 9, 3, 1);
        stroke(end, side * 9, end + 13, 0, 3, 1);
      }
    }
    for (let u = a + ((time * 235) % 136); u < b; u += 136) {
      const pulse = Math.min(1, (u - a) / 30, (b - u) / 30);
      stroke(u - 24, 0, u, 0, 4, pulse);
      stroke(u - 6, 0, u + 3, 0, 4, pulse, 0xff_ff_ff);
    }
  };
  const update = (
    castles: CastleState[],
    focus: Position,
    time: number,
    strength: number
  ) => {
    model.count = 0;
    if (strength <= 0) {
      return;
    }
    for (const connection of connections(castles)) {
      draw(connection, focus, time, strength);
    }
    finish();
  };
  return { model, update };
};
