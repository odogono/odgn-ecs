import { describe, expect, test } from 'bun:test';

import {
  StoreError,
  closeStore,
  component,
  createEntity,
  define,
  get,
  openStore,
  put
} from '../index';

const expectInvalidValue = (fn: () => unknown) => {
  let caught: unknown;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(StoreError);
  expect((caught as StoreError).code).toBe('invalid_value');
};

describe('Store JSON safe-integer edge cases', () => {
  test('preserves own __proto__ keys and refuses out-of-range numbers from toJSON or cycles', () => {
    const store = openStore();
    define(
      store,
      component('doc', [
        { name: 'j', type: 'json' },
        { name: 'a', type: 'array' }
      ])
    );
    const id = createEntity(store);

    const withProto = JSON.parse('{"__proto__":{"x":1},"k":2}') as Record<
      string,
      unknown
    >;
    put(store, id, 'doc', { j: withProto });
    const stored = get(store, id, 'doc')!.j as Record<string, unknown>;
    expect(Object.hasOwn(stored, '__proto__')).toBe(true);
    expect(stored['__proto__']).toEqual({ x: 1 });
    expect(stored.k).toBe(2);

    class BadToJson {
      toJSON() {
        return 1e20;
      }
    }
    expectInvalidValue(() =>
      put(store, id, 'doc', { j: { m: new BadToJson() } })
    );
    expectInvalidValue(() =>
      put(store, id, 'doc', { j: { m: { toJSON: () => 1e20 } } })
    );

    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expectInvalidValue(() => put(store, id, 'doc', { j: cyclic }));
    expectInvalidValue(() => put(store, id, 'doc', { a: [cyclic] }));

    closeStore(store);
  });
});
