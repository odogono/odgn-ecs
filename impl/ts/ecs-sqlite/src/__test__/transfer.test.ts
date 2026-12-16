import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { transferCases } from '#ecs-test-support/transfer';
import { describe, expect, test } from 'bun:test';

import { createEngine, listReceipts, storedWorldTime } from '@odgn/ecs/engine';
import {
  closeStore,
  component,
  createEntity,
  define,
  defineCollection,
  entities,
  forkWorld,
  get,
  hostCollections,
  hostPut,
  hostScan,
  memoryBackend,
  put,
  restoreWorld,
  snapshotWorld,
  worldId,
  type StoreError
} from '@odgn/ecs/store';

import {
  DatabaseType,
  createDatabase,
  openSqliteStore,
  sqliteBackend,
  sqliteDb
} from '../index';
import { backends } from './support/backends';

for (const backend of backends) {
  transferCases(backend);
}

describe('SQLite ↔ memory transfer and custom SQL table mappings', () => {
  for (const sql of [
    'CREATE TABLE empty_host (id INTEGER PRIMARY KEY)',
    "INSERT INTO ecs_world_meta VALUES ('unknown', '0')",
    "CREATE TABLE ecs_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL); INSERT INTO ecs_meta VALUES ('unknown','0')"
  ]) {
    test(`refuses a destination with ${sql}`, async () => {
      const dest = openSqliteStore(
        await createDatabase({ type: DatabaseType.BUN })
      );
      try {
        const snap = snapshotWorld(dest);
        const id = worldId(dest);
        for (const statement of sql.split(';')) {
          sqliteDb(dest).exec(statement);
        }
        expect(() => forkWorld(snap, dest)).toThrow(
          expect.objectContaining({ code: 'lossy_transfer' })
        );
        expect(worldId(dest)).toBe(id);
      } finally {
        closeStore(dest);
      }
    });
  }

  test('round-trips SQLite → memory (advance) → SQLite disk file losslessly', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'odgn-ecs-transfer-'));
    const srcPath = join(dir, 'src.db');
    const dstPath = join(dir, 'dst.db');
    try {
      const src = openSqliteStore(
        await createDatabase({ path: srcPath, type: DatabaseType.BUN })
      );
      define(src, component('stats', [{ name: 'hp', type: 'int' }]));
      const hero = createEntity(src);
      put(src, hero, 'stats', { hp: 10 });
      defineCollection(src, 'notes', 'string');
      hostPut(src, 'notes', 'a', { ok: true });
      const origId = worldId(src);

      // Load SQLite → Memory
      const { store: mem } = restoreWorld(snapshotWorld(src), memoryBackend(), {
        writerGeneration: 2
      });
      closeStore(src);

      // Advance in memory
      const eng = createEngine(mem);
      await eng.step(
        step => {
          put(step.store, hero, 'stats', { hp: 25 });
          hostPut(step.store, 'notes', 'b', null);
        },
        { at: 1500, idempotencyKey: 'mem-step-1', receiptResult: { hp: 25 } }
      );

      // Export Memory → SQLite disk file
      const dstDb = await createDatabase({
        path: dstPath,
        type: DatabaseType.BUN
      });
      const { store: dst } = restoreWorld(
        snapshotWorld(mem),
        sqliteBackend(dstDb),
        { writerGeneration: 3 }
      );
      closeStore(mem);
      closeStore(dst);

      // Reopen destination SQLite file and verify everything persisted
      const reopened = openSqliteStore(
        await createDatabase({ path: dstPath, type: DatabaseType.BUN })
      );
      expect(worldId(reopened)).toBe(origId);
      expect(get(reopened, hero, 'stats')).toEqual({ hp: 25 });
      expect(hostScan(reopened, 'notes')).toEqual([
        ['a', { ok: true }],
        ['b', null]
      ]);
      expect(storedWorldTime(reopened)).toBe(1500);
      expect(listReceipts(reopened)).toEqual([
        {
          hasResult: true,
          key: 'mem-step-1',
          result: { hp: 25 },
          worldTime: 1500
        }
      ]);
      closeStore(reopened);
    } finally {
      rmSync(dir, { force: true, recursive: true });
    }
  });

  test('rejects unmapped custom SQL tables with lossy_transfer without damaging source, and accepts explicit mappings', async () => {
    const src = openSqliteStore(
      await createDatabase({ type: DatabaseType.BUN })
    );
    define(src, component('tag', [{ name: 'label', type: 'string' }]));
    const eid = createEntity(src);
    put(src, eid, 'tag', { label: 'keep' });

    sqliteDb(src).exec(
      'CREATE TABLE host_outbox (seq INTEGER PRIMARY KEY, actor INTEGER NOT NULL, text TEXT NOT NULL)'
    );
    sqliteDb(src).exec(
      'INSERT INTO host_outbox (seq, actor, text) VALUES (1, ?1, ?2)',
      [eid, 'hello']
    );

    // Unmapped custom table fails with lossy_transfer and leaves source intact
    let code: string | undefined;
    try {
      snapshotWorld(src);
    } catch (error) {
      code = (error as StoreError).code;
    }
    expect(code).toBe('lossy_transfer');
    expect(get(src, eid, 'tag')).toEqual({ label: 'keep' });
    expect(sqliteDb(src).query('SELECT * FROM host_outbox')).toEqual([
      { actor: eid, seq: 1, text: 'hello' }
    ]);

    // Explicit mapping transfers custom SQL rows into a Host collection
    const snap = snapshotWorld(src, {
      customTables: {
        host_outbox: {
          collection: 'outbox',
          key: row => Number(row.seq),
          keyType: 'int',
          value: row => ({ actor: Number(row.actor), text: String(row.text) })
        }
      }
    });
    const { store: mem } = restoreWorld(snap, memoryBackend(), {
      writerGeneration: 2
    });
    expect(hostScan(mem, 'outbox')).toEqual([
      [1, { actor: eid, text: 'hello' }]
    ]);

    // Explicit 'ignore' records the ignored table and drops its rows
    const ignoredSnap = snapshotWorld(src, {
      customTables: { host_outbox: 'ignore' }
    });
    expect(ignoredSnap.ignoredCustomTables).toEqual(['host_outbox']);
    const restoredIgnored = restoreWorld(ignoredSnap, memoryBackend(), {
      writerGeneration: 3
    });
    expect(restoredIgnored.ignoredCustomTables).toEqual(['host_outbox']);
    closeStore(restoredIgnored.store);
    const forked = forkWorld(ignoredSnap, memoryBackend());
    expect(hostCollections(forked).size).toBe(0);

    closeStore(src);
    closeStore(mem);
    closeStore(forked);
  });

  test('failed Restore rolls back SQLite destination World ID', async () => {
    const src = openSqliteStore(
      await createDatabase({ type: DatabaseType.BUN })
    );
    define(src, component('tag', [{ name: 'label', type: 'string' }]));
    const eid = createEntity(src);
    put(src, eid, 'tag', { label: 'ok' });
    const snap = snapshotWorld(src);
    snap.data.tag = [[eid, { label: 123 as unknown as string }]];

    const dest = openSqliteStore(
      await createDatabase({ type: DatabaseType.BUN })
    );
    const destIdBefore = worldId(dest);
    let code: string | undefined;
    try {
      restoreWorld(snap, dest, { writerGeneration: 2 });
    } catch (error) {
      code = (error as StoreError).code;
    }
    expect(code).toBe('invalid_value');
    expect(worldId(dest)).toBe(destIdBefore);
    expect(entities(dest)).toEqual([]);

    closeStore(src);
    closeStore(dest);
  });

  test('rejects custom-table mapping key clashes with lossy_transfer', async () => {
    const src = openSqliteStore(
      await createDatabase({ type: DatabaseType.BUN })
    );
    defineCollection(src, 'outbox', 'int');
    hostPut(src, 'outbox', 1, 'existing');
    sqliteDb(src).exec(
      'CREATE TABLE host_outbox (seq INTEGER PRIMARY KEY, text TEXT NOT NULL)'
    );
    sqliteDb(src).exec(
      "INSERT INTO host_outbox (seq, text) VALUES (1, 'first'), (2, 'second')"
    );

    // Clash with existing Host collection key
    let clashExisting: string | undefined;
    try {
      snapshotWorld(src, {
        customTables: {
          host_outbox: {
            collection: 'outbox',
            key: row => Number(row.seq),
            keyType: 'int'
          }
        }
      });
    } catch (error) {
      clashExisting = (error as StoreError).code;
    }
    expect(clashExisting).toBe('lossy_transfer');

    // Duplicate key generated within the custom table itself
    let clashDup: string | undefined;
    try {
      snapshotWorld(src, {
        customTables: {
          host_outbox: {
            collection: 'mapped',
            key: () => 42,
            keyType: 'int'
          }
        }
      });
    } catch (error) {
      clashDup = (error as StoreError).code;
    }
    expect(clashDup).toBe('lossy_transfer');

    closeStore(src);
  });
});
