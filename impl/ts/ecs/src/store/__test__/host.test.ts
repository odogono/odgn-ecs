import { describe, expect, test } from 'bun:test';

import {
  StoreError,
  closeStore,
  defineCollection,
  hostCount,
  hostGet,
  hostPut,
  openStore
} from '../index';

describe('host collections', () => {
  test('rejects non-JSON values on memory backend', () => {
    const store = openStore();
    defineCollection(store, 'kv', 'string');
    for (const bad of [
      undefined,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      1n,
      () => 1,
      Symbol('x'),
      { a: undefined },
      [Number.NaN],
      '\uD800',
      { '\uD800': 1 }
    ]) {
      let code: string | undefined;
      try {
        hostPut(store, 'kv', 'k', bad);
      } catch (error) {
        code = (error as { code?: string }).code;
      }
      expect(code).toBe('invalid_value');
    }
    // Reject lone-surrogate string keys so memory and SQLite never disagree
    expect(() => hostPut(store, 'kv', '\uD800', 1)).toThrow(StoreError);
    expect(() => hostGet(store, 'kv', '\uD800')).toThrow(StoreError);
    // Normalize -0 to 0
    hostPut(store, 'kv', 'neg_zero', -0);
    expect(Object.is(hostGet(store, 'kv', 'neg_zero'), 0)).toBe(true);
    expect(hostCount(store, 'kv')).toBe(1);
    closeStore(store);
  });
});
