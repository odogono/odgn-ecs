import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, test } from 'bun:test';

import { DatabaseType, createDatabase } from '../../db';
import {
  StoreError,
  closeStore,
  defineCollection,
  hostCollections,
  hostCount,
  hostGet,
  hostPut,
  hostScan,
  openStore
} from '../index';

describe('host collections', () => {
  test('preserves definitions, key types, null vs missing, and ordering across SQLite reopen', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'odgn-ecs-host-'));
    const path = join(dir, 'world.db');

    try {
      const db1 = await createDatabase({ path, type: DatabaseType.BUN });
      const s1 = openStore(db1);
      defineCollection(s1, 'notes', 'string');
      defineCollection(s1, 'seq', 'int');
      hostPut(s1, 'notes', 'a', { ok: true });
      hostPut(s1, 'notes', 'b', null);
      hostPut(s1, 'notes', '\uE000', 'pua');
      hostPut(s1, 'notes', '😀', 'emoji');
      hostPut(s1, 'seq', 10, 'ten');
      hostPut(s1, 'seq', -2, 'neg');
      hostPut(s1, 'seq', 2, 'two');
      closeStore(s1);

      const db2 = await createDatabase({ path, type: DatabaseType.BUN });
      const s2 = openStore(db2);
      expect(Object.fromEntries(hostCollections(s2))).toEqual({
        notes: 'string',
        seq: 'int'
      });
      expect(hostGet(s2, 'notes', 'b')).toBeNull();
      expect(hostGet(s2, 'notes', 'missing')).toBeUndefined();
      expect(hostCount(s2, 'notes')).toBe(4);
      expect(hostScan(s2, 'notes')).toEqual([
        ['a', { ok: true }],
        ['b', null],
        ['\uE000', 'pua'],
        ['😀', 'emoji']
      ]);
      expect(hostScan(s2, 'seq')).toEqual([
        [-2, 'neg'],
        [2, 'two'],
        [10, 'ten']
      ]);

      // Redeclaring with the wrong key type fails after reopen
      expect(() => defineCollection(s2, 'notes', 'int')).toThrow(StoreError);
      closeStore(s2);
    } finally {
      rmSync(dir, { force: true, recursive: true });
    }
  });

  test('rejects non-JSON values on both memory and SQLite backends', async () => {
    const stores = [
      openStore(),
      openStore(await createDatabase({ type: DatabaseType.BUN }))
    ];

    for (const store of stores) {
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
      // Normalize -0 to 0 across both backends
      hostPut(store, 'kv', 'neg_zero', -0);
      expect(Object.is(hostGet(store, 'kv', 'neg_zero'), 0)).toBe(true);
      expect(hostCount(store, 'kv')).toBe(1);
      closeStore(store);
    }
  });
});
