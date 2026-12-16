export const WIDTH = 1600;
export const HEIGHT = 900;

export type Position = { x: number; y: number };
export type Arena = { height: number; range: number; width: number };
export const CLASSIC: Arena = { height: HEIGHT, range: Infinity, width: WIDTH };
export const SECTOR: Arena = {
  height: HEIGHT * 3,
  range: 850,
  width: WIDTH * 3
};

export const displacement = (from: Position, to: Position, arena: Arena) => ({
  x: wrappedDelta(from.x, to.x, arena.width),
  y: wrappedDelta(from.y, to.y, arena.height)
});

export const distanceTo = (from: Position, to: Position, arena: Arena) => {
  const { x, y } = displacement(from, to, arena);
  return Math.hypot(x, y);
};

export const wrap = (v: number, span: number) =>
  v < 0 ? v + span : v >= span ? v - span : v;

/** Shortest signed displacement between two positions on one axis. */
export const wrappedDelta = (from: number, to: number, span: number) => {
  const delta = to - from;
  if (delta > span / 2) {
    return delta - span;
  }
  return delta < -span / 2 ? delta + span : delta;
};

export const wrappedLerp = (
  from: number,
  to: number,
  t: number,
  span: number
) => wrap(from + wrappedDelta(from, to, span) * t, span);

/** Visit the original position and up to three copies across edges and corners. */
export const forEachWrappedPosition = (
  x: number,
  y: number,
  radius: number,
  visit: (x: number, y: number) => void
) => {
  visit(x, y);
  const dx = x < radius ? WIDTH : x + radius > WIDTH ? -WIDTH : 0;
  const dy = y < radius ? HEIGHT : y + radius > HEIGHT ? -HEIGHT : 0;
  if (dx) {
    visit(x + dx, y);
  }
  if (dy) {
    visit(x, y + dy);
    if (dx) {
      visit(x + dx, y + dy);
    }
  }
};
