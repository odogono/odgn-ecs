import { StoreError } from './error';

/**
 * Validates that `value` is JSON-compatible with valid UTF-8 strings (no lone
 * surrogates, non-finite numbers, non-plain objects, or circular references).
 * Shared internally by Host collections and Step receipts.
 */
export const checkJsonValue = (
  value: unknown,
  seen = new Set<unknown>()
): void => {
  if (value === null || typeof value === 'boolean') {
    return;
  }
  if (typeof value === 'string') {
    if (!value.isWellFormed()) {
      throw new StoreError(
        'invalid_value',
        'JSON string values must be valid UTF-8.'
      );
    }
    return;
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new StoreError(
        'invalid_value',
        'Values must be JSON-compatible (finite numbers only).'
      );
    }
    return;
  }
  if (typeof value !== 'object') {
    throw new StoreError(
      'invalid_value',
      `Values must be JSON-compatible (got ${typeof value}).`
    );
  }
  if (seen.has(value)) {
    throw new StoreError(
      'invalid_value',
      'Values must not contain circular references.'
    );
  }
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      for (const item of value) {
        checkJsonValue(item, seen);
      }
      return;
    }
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) {
      throw new StoreError(
        'invalid_value',
        'Values must be plain JSON objects.'
      );
    }
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (!k.isWellFormed()) {
        throw new StoreError(
          'invalid_value',
          'JSON object keys must be valid UTF-8.'
        );
      }
      checkJsonValue(v, seen);
    }
  } finally {
    seen.delete(value);
  }
};

/**
 * Whether every number nested in a `json` or `array` value is finite and,
 * when whole, within the shared safe integer range `±(2^53 - 1)` (ADR 0014).
 */
export const isSafeJson = (
  value: unknown,
  seen = new Set<unknown>()
): boolean => {
  if (typeof value === 'number') {
    return (
      Number.isFinite(value) &&
      (!Number.isInteger(value) || Number.isSafeInteger(value))
    );
  }
  if (typeof value === 'bigint') {
    return false;
  }
  if (value === null || typeof value !== 'object') {
    return true;
  }
  if (seen.has(value)) {
    return false;
  }
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.every(item => isSafeJson(item, seen));
    }
    return Object.values(value).every(item => isSafeJson(item, seen));
  } finally {
    seen.delete(value);
  }
};

export const INVALID_SAFE_JSON = Symbol('invalid_safe_json');

const isPlainObject = (v: object): v is Record<string, unknown> => {
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
};

/**
 * Validates nested numbers against the shared safe integer range `±(2^53 - 1)`
 * while copying arrays and plain objects in one pass so Host getters are read
 * at most once. Returns `INVALID_SAFE_JSON` if any nested value is invalid.
 */
export const snapshotSafeJson = (
  value: unknown,
  seen = new Set<unknown>()
): unknown => {
  if (typeof value === 'number') {
    return Number.isFinite(value) &&
      (!Number.isInteger(value) || Number.isSafeInteger(value))
      ? value
      : INVALID_SAFE_JSON;
  }
  if (typeof value === 'bigint') {
    return INVALID_SAFE_JSON;
  }
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (seen.has(value)) {
    return INVALID_SAFE_JSON;
  }
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      const out = new Array<unknown>(value.length);
      for (let i = 0; i < value.length; i++) {
        const item = snapshotSafeJson(value[i], seen);
        if (item === INVALID_SAFE_JSON) {
          return INVALID_SAFE_JSON;
        }
        out[i] = item;
      }
      return out;
    }
    if (!isPlainObject(value)) {
      for (const item of Object.values(value)) {
        if (snapshotSafeJson(item, seen) === INVALID_SAFE_JSON) {
          return INVALID_SAFE_JSON;
        }
      }
      return value;
    }
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      const item = snapshotSafeJson(v, seen);
      if (item === INVALID_SAFE_JSON) {
        return INVALID_SAFE_JSON;
      }
      out[k] = item;
    }
    return out;
  } finally {
    seen.delete(value);
  }
};
