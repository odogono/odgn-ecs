// Batch boundaries and repeated writes to the same entity.
import { expect, test } from 'bun:test';

import {
  closeStore,
  component,
  createEntity,
  define,
  deleteEntity,
  discardChanges,
  get,
  openStore,
  put,
  putMany,
  query,
  takeChanges
} from '../index';

const setup = async (n: number) => {
  const store = openStore();
  define(store, component('stats', [{ name: 'hp', type: 'int' }]));
  const ids = Array.from({ length: n }, () => createEntity(store));
  return { ids, store };
};

test('writes more rows than one statement holds', async () => {
  const { ids, store } = await setup(600);
  putMany(
    store,
    'stats',
    ids.map(eid => [eid, { hp: eid }] as const)
  );
  expect(query(store, { with: ['stats'] })).toHaveLength(600);
  closeStore(store);
});

test('a bad row in a later statement undoes the earlier ones', async () => {
  const { ids, store } = await setup(600);
  deleteEntity(store, ids[500]!);
  expect(() =>
    putMany(
      store,
      'stats',
      ids.map(eid => [eid, { hp: 1 }] as const)
    )
  ).toThrow(expect.objectContaining({ code: 'unknown_entity' }));
  expect(query(store, { with: ['stats'] })).toHaveLength(0);
  closeStore(store);
});

test('a late unique clash restores original rows and pending changes', () => {
  const store = openStore();
  define(
    store,
    component('handle', [{ name: 'name', type: 'string', unique: true }])
  );
  const existing = createEntity(store);
  const inserted = createEntity(store);
  const pending = createEntity(store);
  put(store, existing, 'handle', { name: 'original' });
  discardChanges(store);
  put(store, pending, 'handle', { name: 'pending' });

  expect(() =>
    putMany(store, 'handle', [
      [existing, { name: 'first' }],
      [existing, { name: 'second' }],
      [inserted, { name: 'third' }],
      [inserted, { name: 'fourth' }],
      [pending, { name: 'second' }]
    ])
  ).toThrow(expect.objectContaining({ code: 'constraint' }));

  expect(get(store, existing, 'handle')).toEqual({ name: 'original' });
  expect(get(store, inserted, 'handle')).toBeUndefined();
  expect(takeChanges(store)).toEqual([
    [pending, 'handle', 'added', { name: 'pending' }]
  ]);
  closeStore(store);
});

test('repeated writes report one change per entity and omit unchanged rows', async () => {
  const { ids, store } = await setup(3);
  const existing = ids[0]!;
  const inserted = ids[1]!;
  const unchanged = ids[2]!;
  put(store, existing, 'stats', { hp: 1 });
  put(store, unchanged, 'stats', { hp: 5 });
  discardChanges(store);

  putMany(store, 'stats', [
    [existing, { hp: 1 }],
    [existing, { hp: 2 }],
    [inserted, { hp: 3 }],
    [inserted, { hp: 4 }],
    [unchanged, { hp: 5 }]
  ]);
  expect(takeChanges(store)).toEqual([
    [existing, 'stats', 'changed', { hp: 2 }],
    [inserted, 'stats', 'added', { hp: 4 }]
  ]);
  closeStore(store);
});
