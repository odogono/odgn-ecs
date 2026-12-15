import { describe, expect, test } from 'bun:test';

import { DatabaseType, createDatabase } from '../../db';
import {
  component,
  createEntity,
  define,
  get,
  openStore,
  put,
  query,
  rollback
} from '../index';

const open = async () =>
  openStore(await createDatabase({ type: DatabaseType.BUN }));

describe('the store over the SQLite backend', () => {
  test('reads a component whose name is also a table alias', async () => {
    const store = await open();
    define(store, component('e', [{ name: 'n', type: 'int' }]));
    const eid = createEntity(store);
    put(store, eid, 'e', { n: 1 });
    expect(get(store, eid, 'e')).toEqual({ n: 1 });
    expect(query(store, { where: [['e', 'n', 1]] })).toEqual([eid]);
  });

  test('refuses a malformed condition on an undefined component', async () => {
    const store = await open();
    expect(() =>
      query(store, { where: [['missing', 'x', 'bad', 1]] as never })
    ).toThrow(TypeError);
  });

  test('a second Store over the backend sees the definitions', async () => {
    const store = await open();
    define(store, component('tag', []));
    const again = openStore(store.backend);
    const eid = createEntity(again);
    put(again, eid, 'tag', {});
    expect(get(again, eid, 'tag')).toEqual({});
  });

  test('reports a failure that is no constraint as sqlite', async () => {
    const store = await open();
    define(store, component('stats', [{ name: 'hp', type: 'int' }]));
    const eid = createEntity(store);
    store.db.exec('PRAGMA query_only = ON');
    expect(() => put(store, eid, 'stats', { hp: 1 })).toThrow(
      expect.objectContaining({ code: 'sqlite' })
    );
    expect(() => rollback(store)).toThrow(
      expect.objectContaining({ code: 'sqlite' })
    );
  });
});
