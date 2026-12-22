import { StoreError } from './error';

const isPlainObject = (v: object): v is Record<string, unknown> => {
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
};

const isSafeJsonNumber = (v: number): boolean =>
  Number.isFinite(v) && (!Number.isInteger(v) || Number.isSafeInteger(v));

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
    if (!isPlainObject(value)) {
      throw new StoreError(
        'invalid_value',
        'Values must be plain JSON objects.'
      );
    }
    for (const [k, v] of Object.entries(value)) {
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

export const INVALID_SAFE_JSON = Symbol('invalid_safe_json');

const walkSafeJson = (
  value: unknown,
  copy: boolean,
  seen: Set<unknown>
): unknown => {
  if (typeof value === 'number') {
    return isSafeJsonNumber(value) ? value : INVALID_SAFE_JSON;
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
      if (!copy) {
        for (let i = 0; i < value.length; i++) {
          if (walkSafeJson(value[i], false, seen) === INVALID_SAFE_JSON) {
            return INVALID_SAFE_JSON;
          }
        }
        return value;
      }
      const out = new Array<unknown>(value.length);
      for (let i = 0; i < value.length; i++) {
        const item = walkSafeJson(value[i], true, seen);
        if (item === INVALID_SAFE_JSON) {
          return INVALID_SAFE_JSON;
        }
        out[i] = item;
      }
      return out;
    }
    const toJSON = (value as { toJSON?: unknown }).toJSON;
    if (typeof toJSON === 'function') {
      const serialized: unknown = (toJSON as () => unknown).call(value);
      const checked = walkSafeJson(serialized, copy, seen);
      if (checked === INVALID_SAFE_JSON) {
        return INVALID_SAFE_JSON;
      }
      // Plain objects with `toJSON` resolve to their validated JSON output;
      // non-plain instances (such as symbolic EDLReference during Preflight)
      // stay intact after their serialised form has been checked.
      return isPlainObject(value) ? checked : value;
    }
    if (!isPlainObject(value)) {
      for (const item of Object.values(value)) {
        if (walkSafeJson(item, false, seen) === INVALID_SAFE_JSON) {
          return INVALID_SAFE_JSON;
        }
      }
      return value;
    }
    if (!copy) {
      for (const item of Object.values(value)) {
        if (walkSafeJson(item, false, seen) === INVALID_SAFE_JSON) {
          return INVALID_SAFE_JSON;
        }
      }
      return value;
    }
    // Use Object.fromEntries so an own `__proto__` key stays an own property.
    const entries: [string, unknown][] = [];
    for (const [k, v] of Object.entries(value)) {
      const item = walkSafeJson(v, true, seen);
      if (item === INVALID_SAFE_JSON) {
        return INVALID_SAFE_JSON;
      }
      entries.push([k, item]);
    }
    return Object.fromEntries(entries);
  } finally {
    seen.delete(value);
  }
};

/**
 * Whether every number nested in a `json` or `array` value is finite and,
 * when whole, within the shared safe integer range `±(2^53 - 1)` (ADR 0014).
 */
export const isSafeJson = (value: unknown): boolean =>
  walkSafeJson(value, false, new Set()) !== INVALID_SAFE_JSON;

/**
 * Validates nested numbers against the shared safe integer range `±(2^53 - 1)`
 * while copying arrays and plain objects in one pass so Host getters are read
 * at most once. Returns `INVALID_SAFE_JSON` if any nested value is invalid.
 */
export const snapshotSafeJson = (value: unknown): unknown =>
  walkSafeJson(value, true, new Set());
