/** World time 0, 2000-01-01T00:00:00Z, in microseconds since the Unix epoch */
export const EPOCH_US = 946_684_800_000_000;

/**
 * Last World time (ms) whose timer instant (`EPOCH_US + ms * 1000`) stays
 * within ±(2^53 - 1) (ADR 0014). Falls in the year 2255.
 */
export const MAX_WORLD_TIME = 8_060_514_454_740;

/** Largest supported timer instant in microseconds since the Unix epoch */
export const MAX_TIMER_AT = EPOCH_US + MAX_WORLD_TIME * 1000;

/** Smallest supported timer instant in microseconds since the Unix epoch */
export const MIN_TIMER_AT = Number.MIN_SAFE_INTEGER;

const UNSIGNED_INT_RE = /^\d+$/;

/** Returns whether `ms` is a valid World time (integer in `0..MAX_WORLD_TIME`). */
export const isWorldTime = (ms: unknown): ms is number =>
  typeof ms === 'number' &&
  Number.isSafeInteger(ms) &&
  ms >= 0 &&
  ms <= MAX_WORLD_TIME;

/**
 * Returns whether `at` is a valid timer instant (integer microseconds since
 * the Unix epoch in `MIN_TIMER_AT..MAX_TIMER_AT`).
 */
export const isTimerAt = (at: unknown): at is number =>
  typeof at === 'number' &&
  Number.isSafeInteger(at) &&
  at >= MIN_TIMER_AT &&
  at <= MAX_TIMER_AT;

/**
 * Checks that `ms` is a valid World time: an integer from `0` to
 * `MAX_WORLD_TIME` milliseconds inclusive. Throws `TypeError` otherwise.
 */
export const checkWorldTime = (ms: unknown): number => {
  if (!isWorldTime(ms)) {
    throw new TypeError(
      `World time must be an integer from 0 to ${MAX_WORLD_TIME} ms, got ${String(ms)}.`
    );
  }
  // Normalise -0 to 0
  return ms === 0 ? 0 : ms;
};

/**
 * Checks that `at` is a valid timer instant: an integer in microseconds since
 * the Unix epoch within `[MIN_TIMER_AT, MAX_TIMER_AT]`. Throws `TypeError`
 * otherwise.
 */
export const checkTimerAt = (at: unknown): number => {
  if (!isTimerAt(at)) {
    throw new TypeError(
      `Timer instant must be an integer from ${MIN_TIMER_AT} to ${MAX_TIMER_AT} microseconds, got ${String(at)}.`
    );
  }
  // Normalise -0 to 0
  return at === 0 ? 0 : at;
};

/**
 * Parses a stored `ecs_engine_meta.world_time` decimal string and checks that
 * it is a valid World time. Throws `TypeError` otherwise.
 */
export const parseStoredWorldTime = (raw: unknown): number => {
  if (typeof raw !== 'string' || !UNSIGNED_INT_RE.test(raw)) {
    throw new TypeError(
      `Stored world_time '${String(raw)}' is not a valid World time.`
    );
  }
  return checkWorldTime(Number(raw));
};
