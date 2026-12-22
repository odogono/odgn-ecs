import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, expect, test } from 'bun:test';

import {
  begin,
  closeStore,
  component,
  createEntity,
  define,
  openStore,
  put,
  rollback,
  select,
  type Store
} from '@odgn/ecs/store';

import {
  DatabaseType,
  createDatabase,
  sqliteBackend,
  type Database
} from '../index';

let dir: string;
let writer: Database;
let store: Store;
let afterRead: (() => void) | undefined;

/** Runs `afterRead` between a read of `c_v` and whatever statement follows */
const interleaved = (db: Database): Database =>
  new Proxy(db, {
    get: (target, key) => {
      const value = Reflect.get(target, key) as unknown;
      if (typeof value !== 'function') {
        return value;
      }
      return (...args: unknown[]) => {
        const result = (value as (...a: unknown[]) => unknown).apply(
          target,
          args
        );
        if (key === 'query' && String(args[0]).includes('"c_v"')) {
          afterRead?.();
        }
        return result;
      };
    }
  });

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'odgn-ecs-select-'));
  const options = { path: join(dir, 'world.db'), type: DatabaseType.BUN };
  store = openStore(
    sqliteBackend(
      interleaved(await createDatabase({ ...options, walMode: 'WAL' }))
    )
  );
  define(store, component('v', [{ name: 'j', type: 'json' }]));
  writer = await createDatabase(options);
});

afterEach(() => {
  afterRead = undefined;
  writer.close();
  closeStore(store);
  rmSync(dir, { force: true, recursive: true });
});

test('a JSON condition holds for the data returned while another connection writes', () => {
  const eid = createEntity(store);
  put(store, eid, 'v', { j: 'A' });
  let writes = 0;
  afterRead = () => {
    writes++;
    writer.exec(`UPDATE c_v SET j = '"B"'`);
  };
  expect(select(store, ['v'], { where: [['v', 'j', 'A']] })).toEqual([
    [eid, { v: { j: 'A' } }]
  ]);
  expect(writes).toBe(1);
  expect(select(store, ['v'], { where: [['v', 'j', 'A']] })).toEqual([]);
});

test('a select of more components than one statement joins reads one state', () => {
  const names = Array.from({ length: 61 }, (_, i) => `w${i}`);
  for (const name of names) {
    define(store, component(name, [{ name: 'n', type: 'int' }]));
  }
  const eid = createEntity(store);
  put(store, eid, 'v', { j: 'A' });
  put(store, eid, 'w60', { n: 1 });
  const opts = { where: [['v', 'j', 'A']] } as const;
  afterRead = () => writer.exec(`UPDATE c_v SET j = '"B"'`);
  expect(select(store, names, opts)).toEqual([[eid, { w60: { n: 1 } }]]);
  afterRead = undefined;
  expect(select(store, names, opts)).toEqual([]);

  // Inside a transaction it reads that transaction and leaves it open
  begin(store);
  put(store, eid, 'v', { j: 'A' });
  expect(select(store, names, opts)).toEqual([[eid, { w60: { n: 1 } }]]);
  rollback(store);
  expect(select(store, names, opts)).toEqual([]);
});
