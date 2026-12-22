import { describe, expect, test } from 'bun:test';

import {
  StoreError,
  closeStore,
  component,
  components,
  createEntity,
  define,
  get,
  openStore,
  put,
  select
} from '@odgn/ecs/store';

import { DatabaseType, createDatabase, sqliteBackend } from '../index';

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

const nums = component('nums', [
  { name: 'i', type: 'int' },
  { name: 'ref', type: 'eid' },
  { name: 'j', type: 'json' },
  { name: 'a', type: 'array' },
  { name: 'f', type: 'float' }
]);

for (const [label, type] of [
  ['bun:sqlite', DatabaseType.BUN],
  ['sqlite-wasm', DatabaseType.WASM]
] as const) {
  describe(`${label} safe integer read validation (S6, ADR 0014)`, () => {
    test('opens a World with legacy out-of-range integers and REALs in int/eid columns, but refuses reading those components', async () => {
      // Reopen a fresh SQLite store over a DB that already holds legacy rows
      const db = await createDatabase({ path: ':memory:', type });
      const init = openStore(sqliteBackend(db));
      define(init, nums);
      const eOk = createEntity(init);
      const eBad = createEntity(init);
      put(init, eOk, 'nums', {
        a: [-9_007_199_254_740_991, 9_007_199_254_740_991],
        f: 1e20,
        i: -9_007_199_254_740_991,
        j: { max: 9_007_199_254_740_991, min: -9_007_199_254_740_991 },
        ref: eOk
      });
      db.exec(
        `INSERT INTO c_nums (eid, i) VALUES (${eBad}, 9223372036854775807)`
      );
      // Opening another Store wrapper over db succeeds without touching c_nums
      const reopened = openStore(sqliteBackend(db));
      expect(get(reopened, eOk, 'nums')).toEqual({
        a: [-9_007_199_254_740_991, 9_007_199_254_740_991],
        f: 1e20,
        i: -9_007_199_254_740_991,
        j: { max: 9_007_199_254_740_991, min: -9_007_199_254_740_991 },
        ref: eOk
      });
      expectInvalidValue(() => get(reopened, eBad, 'nums'));
      expectInvalidValue(() => components(reopened, eBad));
      expectInvalidValue(() => select(reopened, ['nums'], { eids: [eBad] }));
      closeStore(reopened);

      // Verify every single legacy corruption kind fails with invalid_value on read
      const db3 = await createDatabase({ path: ':memory:', type });
      const s3 = openStore(sqliteBackend(db3));
      define(s3, nums);
      // Disable foreign keys only while seeding a legacy REAL in an eid column
      db3.exec('PRAGMA foreign_keys = OFF');
      const cases = [
        ['int 2^53', 'i', '9007199254740992'],
        ['int -2^53', 'i', '-9007199254740992'],
        ['int 2^63-1', 'i', '9223372036854775807'],
        ['int -2^63', 'i', '-9223372036854775808'],
        ['int REAL 2.5', 'i', '2.5'],
        ['int REAL 1.2345678901234567e19', 'i', '1.2345678901234567e19'],
        ['int REAL 1e20', 'i', '1e20'],
        ['eid REAL 2.5', 'ref', '2.5'],
        ['eid REAL 1e20', 'ref', '1e20'],
        ['eid 2^53', 'ref', '9007199254740992'],
        ['json big int', 'j', `'{"x":9007199254740992}'`],
        ['json 64-bit int', 'j', `'{"x":9223372036854775807}'`],
        ['array big int', 'a', `'[-9007199254740992]'`]
      ] as const;

      for (const [, col, expr] of cases) {
        const eid = createEntity(s3);
        db3.exec(`INSERT INTO c_nums (eid, ${col}) VALUES (${eid}, ${expr})`);
        expectInvalidValue(() => get(s3, eid, 'nums'));
      }
      db3.exec('PRAGMA foreign_keys = ON');

      // Preserves own `__proto__` keys and refuses out-of-range numbers from `toJSON`
      const protoEid = createEntity(s3);
      const withProto = JSON.parse('{"__proto__":{"x":1},"k":2}') as Record<
        string,
        unknown
      >;
      put(s3, protoEid, 'nums', { j: withProto });
      const readBack = get(s3, protoEid, 'nums')!.j as Record<string, unknown>;
      expect(Object.hasOwn(readBack, '__proto__')).toBe(true);
      expect(readBack['__proto__']).toEqual({ x: 1 });
      expect(readBack.k).toBe(2);

      class BadToJson {
        toJSON() {
          return 1e20;
        }
      }
      expectInvalidValue(() =>
        put(s3, protoEid, 'nums', { j: { m: new BadToJson() } })
      );
      expectInvalidValue(() =>
        put(s3, protoEid, 'nums', { j: { m: { toJSON: () => 1e20 } } })
      );
      expect((get(s3, protoEid, 'nums')!.j as Record<string, unknown>).k).toBe(
        2
      );

      closeStore(s3);
    });
  });
}
