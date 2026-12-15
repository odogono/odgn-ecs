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
