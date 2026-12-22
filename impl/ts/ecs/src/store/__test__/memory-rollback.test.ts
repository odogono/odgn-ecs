import { expect, test } from 'bun:test';

import {
  begin,
  closeStore,
  commit,
  component,
  createEntity,
  define,
  deleteEntity,
  discardChanges,
  get,
  openStore,
  put,
  release,
  rollback,
  rollbackTo,
  savepoint,
  snapshotWorld,
  takeChanges
} from '../index';

test('a released cascade and a reused ID roll back with the outer transaction', () => {
  const store = openStore();
  const { edl, engine } = store.backend;
  define(
    store,
    component('parent', [{ name: 'target', onDelete: 'cascade', type: 'eid' }])
  );
  define(
    store,
    component('focus', [{ name: 'target', onDelete: 'nullify', type: 'eid' }])
  );
  define(
    store,
    component('edl_definition', [{ name: 'name', type: 'string' }])
  );
  const survivor = createEntity(store);
  const root = createEntity(store);
  const child = createEntity(store);
  put(store, child, 'parent', { target: root });
  put(store, survivor, 'focus', { target: child });
  put(store, child, 'edl_definition', { name: 'pilot' });
  edl.setEntityLineage(child, ['ship']);
  edl.setValues(child, { parent: { target: root } });
  edl.syncEntityScripts(
    [root, survivor, child].map(eid => ({ eid, src: String(eid) }))
  );
  const timer = {
    args: '[]',
    at: 10,
    message: 'tick',
    name: 'move',
    owner: child,
    script: 'ship'
  };
  engine.scheduleTimer(timer);
  const before = snapshotWorld(store);

  begin(store);
  discardChanges(store);
  savepoint(store, 'delete');
  deleteEntity(store, root);
  expect(get(store, survivor, 'focus')).toEqual({ target: null });
  expect(edl.deletedNames().get('pilot')).toBe(child);
  expect(engine.listTimers()).toEqual([]);
  release(store, 'delete');
  store.backend.insertEntity(child);
  expect(edl.entityLineage(child)).toEqual([]);
  const abandoned = engine.scheduleTimer(timer);
  rollback(store);

  expect(snapshotWorld(store)).toEqual(before);
  expect(takeChanges(store)).toEqual([
    [survivor, 'focus', 'added', { target: child }],
    [child, 'edl_definition', 'added', { name: 'pilot' }],
    [child, 'parent', 'added', { target: root }]
  ]);
  expect(engine.scheduleTimer(timer)).toBeGreaterThan(abandoned);
  closeStore(store);
});

test('repeated savepoint names isolate writes, migrations and consumed change notes', () => {
  const store = openStore();
  define(store, component('stats', [{ name: 'hp', type: 'int' }]));
  const eid = createEntity(store);
  put(store, eid, 'stats', { hp: 1 });
  discardChanges(store);
  savepoint(store, 'step');
  put(store, eid, 'stats', { hp: 2 });
  savepoint(store, 'step');
  const notes = store.backend.takeChanges();
  notes[0]!.existed = false;
  define(store, component('stats', [{ name: 'mp', type: 'int' }]));
  put(store, eid, 'stats', { mp: 3 });
  rollbackTo(store, 'step');
  expect(takeChanges(store)).toEqual([[eid, 'stats', 'changed', { hp: 2 }]]);
  rollback(store);
  expect(get(store, eid, 'stats')).toEqual({ hp: 1 });
  expect(takeChanges(store)).toEqual([]);
  expect(store.backend.inTransaction()).toBe(false);

  begin(store);
  put(store, eid, 'stats', { hp: 4 });
  commit(store);
  begin(store);
  put(store, eid, 'stats', { hp: 5 });
  rollback(store);
  expect(get(store, eid, 'stats')).toEqual({ hp: 4 });
  closeStore(store);
});

test('rolling back to an outer savepoint restores host, engine and EDL state', () => {
  const store = openStore();
  const b = store.backend;
  const { edl, engine, host } = b;
  host.define('items', 'string');
  host.put('items', 'string', 'first', { count: 1 });
  engine.insertWaiting(null, 'first');
  const second = engine.insertWaiting(null, 'second');
  engine.insertWaiting(null, 'third');
  engine.putReceipt({
    hasResult: true,
    key: 'a',
    result: { ok: true },
    worldTime: 0
  });
  edl.replaceAtoms([{ bases: ['base'], name: 'player' }]);
  const before = snapshotWorld(store);

  savepoint(store, 'outer');
  engine.deleteWaiting(second);
  engine.takeWaiting();
  const abandoned = engine.insertWaiting(null, 'abandoned');
  engine.pruneReceipts();
  engine.setWorldTime(20);
  b.recordSystemRun('move', 20);
  b.setFrameTime(20.5);
  b.setWorldId(crypto.randomUUID());
  savepoint(store, 'inner');
  host.delete('items', 'string', 'first');
  host.put('items', 'string', 'first', null);
  host.define('other', 'int');
  host.put('other', 'int', 1, 2);
  edl.replaceAtoms([]);
  edl.setHash('changed');
  rollbackTo(store, 'outer');

  expect(snapshotWorld(store)).toEqual(before);
  expect(engine.insertWaiting(null, 'next')).toBeGreaterThan(abandoned);
  expect(() => rollbackTo(store, 'inner')).toThrow('No transaction is open');
  closeStore(store);
});
