import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, test } from 'bun:test';

import { defineComponent, s } from '@odgn/ecs/component';
import { createEngine, type StepResult } from '@odgn/ecs/engine';
import {
  StoreError,
  closeStore,
  component,
  createEntity,
  define,
  defineCollection,
  get,
  hostCollections,
  hostCount,
  hostGet,
  hostPut,
  hostScan,
  openStore,
  put,
  rollback
} from '@odgn/ecs/store';
import { createWorld } from '@odgn/ecs/world';

import {
  DatabaseType,
  createDatabase,
  loadWorld,
  openSqliteStore,
  registerSqliteBackend,
  saveWorld,
  sqliteBackend,
  sqliteDb,
  unregisterSqliteBackend
} from '../index';

const pos = defineComponent({
  id: 'pos',
  schema: { x: s.int(), y: s.int() }
});

afterEach(() => {
  unregisterSqliteBackend();
});

describe('@odgn/ecs-sqlite backend selection and drivers', () => {
  test('explicit SQLite opens work when registered, and fail without falling back when unregistered', async () => {
    unregisterSqliteBackend();
    await expect(
      createWorld([pos], { path: ':memory:' })
    ).rejects.toMatchObject({ code: 'unavailable_backend' });

    registerSqliteBackend();
    const memSqlite = await createWorld([pos], { path: ':memory:' });
    expect(memSqlite.store.backend.name).toBe('sqlite');
    expect(sqliteDb(memSqlite)).toBeDefined();
    await memSqlite.close();

    const dir = mkdtempSync(join(tmpdir(), 'odgn-ecs-sqlite-'));
    try {
      const fileSqlite = await createWorld([pos], {
        path: join(dir, 'world.db')
      });
      expect(fileSqlite.store.backend.name).toBe('sqlite');
      await fileSqlite.close();
    } finally {
      rmSync(dir, { force: true, recursive: true });
    }

    const explicitBun = await createWorld([pos], { type: DatabaseType.BUN });
    expect(explicitBun.store.backend.name).toBe('sqlite');
    await explicitBun.close();

    // Option-only SQLite opens select SQLite when registered
    for (const opts of [
      { cacheSize: 1000 },
      { pageSize: 4096 },
      { enableTracing: false }
    ]) {
      const w = await createWorld([pos], opts);
      expect(w.store.backend.name).toBe('sqlite');
      await w.close();
    }

    await expect(
      createWorld([pos], { type: 'postgres' as DatabaseType })
    ).rejects.toThrow(/Unsupported database type/);
  });

  test('WASM driver works with no path', async () => {
    const db = await createDatabase({ type: DatabaseType.WASM });
    const world = await createWorld([pos], { backend: sqliteBackend(db) });
    expect(world.store.backend.name).toBe('sqlite');
    const e = world.create({ pos: { x: 3, y: 4 } });
    world.flush();
    expect(get(world.store, e.id, 'pos')).toEqual({ x: 3, y: 4 });
    await world.close();

    registerSqliteBackend();
    const registeredWasm = await createWorld([pos], {
      type: DatabaseType.WASM
    });
    expect(registeredWasm.store.backend.name).toBe('sqlite');
    await registeredWasm.close();
  });

  test('sqliteDb throws TypeError on a memory World or Store', async () => {
    const memStore = openStore();
    expect(() => sqliteDb(memStore)).toThrow(TypeError);
    closeStore(memStore);

    const memWorld = await createWorld([pos]);
    expect(() => sqliteDb(memWorld)).toThrow(TypeError);
    await memWorld.close();
  });

  test('custom SQL statements in component definitions work on SQLite Worlds', async () => {
    const stats = defineComponent({
      id: 'metrics',
      schema: { level: s.number(), xp: s.number() },
      statements: {
        byLevel: 'SELECT * FROM tbl_metrics WHERE level = ?1'
      }
    });
    const db = await createDatabase({ type: DatabaseType.BUN });
    const world = await createWorld([stats], { backend: sqliteBackend(db) });
    world.create({ metrics: { level: 5, xp: 100 } });
    world.flush();

    const def = world.defs.get('metrics');
    expect(def?.statements.byLevel).toBeDefined();
    const rows = def!.statements.byLevel!.all([5]);
    expect(rows).toHaveLength(1);
    await world.close();
  });

  test('reports a failure that is no constraint as sqlite', async () => {
    const store = openSqliteStore(
      await createDatabase({ type: DatabaseType.BUN })
    );
    define(store, component('stats', [{ name: 'hp', type: 'int' }]));
    const eid = createEntity(store);
    sqliteDb(store).exec('PRAGMA query_only = ON');
    expect(() => put(store, eid, 'stats', { hp: 1 })).toThrow(
      expect.objectContaining({ code: 'sqlite' })
    );
    expect(() => rollback(store)).toThrow(
      expect.objectContaining({ code: 'invalid_transaction' })
    );
    closeStore(store);
  });

  test('failed saveWorld preserves existing file bytes and loadWorld loads saved files', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'odgn-ecs-save-'));
    try {
      const sentinel = join(dir, 'sentinel.db');
      writeFileSync(sentinel, 'original-bytes');

      const mem = await createWorld([pos]);
      await expect(saveWorld(mem, sentinel)).rejects.toThrow(TypeError);
      expect(readFileSync(sentinel, 'utf8')).toBe('original-bytes');
      await mem.close();

      const savedPath = join(dir, 'saved.db');
      const db = await createDatabase({
        path: savedPath,
        type: DatabaseType.BUN
      });
      const sql = await createWorld([pos], { backend: sqliteBackend(db) });
      sql.create({ pos: { x: 7, y: 8 } });
      sql.flush();
      await sql.close();

      const loaded = await loadWorld([pos], savedPath);
      expect(loaded.queryAll({ with: ['pos'] }).map(e => e.pos)).toEqual([
        { x: 7, y: 8 }
      ]);
      await loaded.close();
    } finally {
      rmSync(dir, { force: true, recursive: true });
    }
  });

  test('host collections survive SQLite disk reopen with UTF-8/int ordering and null vs missing', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'odgn-ecs-host-'));
    const path = join(dir, 'world.db');
    try {
      const s1 = openSqliteStore(
        await createDatabase({ path, type: DatabaseType.BUN })
      );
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

      const s2 = openSqliteStore(
        await createDatabase({ path, type: DatabaseType.BUN })
      );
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
      expect(() => defineCollection(s2, 'notes', 'int')).toThrow(StoreError);
      closeStore(s2);
    } finally {
      rmSync(dir, { force: true, recursive: true });
    }
  });

  test('step receipts survive crash-after-commit and SQLite disk reopen', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'odgn-ecs-receipt-'));
    const path = join(dir, 'world.db');
    const wallet = component('wallet', [
      { default: 0, name: 'gold', type: 'int' }
    ]);
    try {
      const s1 = openSqliteStore(
        await createDatabase({ path, type: DatabaseType.BUN })
      );
      define(s1, wallet);
      const hero = createEntity(s1);
      put(s1, hero, 'wallet', { gold: 100 });

      let inputRuns = 0;
      const e1 = createEngine(s1, undefined, {
        onStep: () => {
          throw new Error('writer crashed after commit before ack');
        },
        worldTime: 0
      });

      await expect(
        e1.step(
          step => {
            inputRuns += 1;
            const cur = get(step.store, hero, 'wallet')!.gold as number;
            put(step.store, hero, 'wallet', { gold: cur - 40 });
            return { remaining: cur - 40 };
          },
          {
            at: 1200,
            idempotencyKey: 'buy-sword-1',
            receiptResult: r => ({ paid: 40, remaining: r.remaining })
          }
        )
      ).rejects.toThrow('writer crashed after commit before ack');
      expect(inputRuns).toBe(1);
      closeStore(s1);

      const s2 = openSqliteStore(
        await createDatabase({ path, type: DatabaseType.BUN })
      );
      define(s2, wallet);
      const notifications: StepResult[] = [];
      let outputCalls = 0;
      const e2 = createEngine(s2, undefined, {
        onStep: r => notifications.push(r),
        output: () => {
          outputCalls += 1;
          return ['should-not-run'];
        }
      });

      const retry = await e2.step(
        step => {
          inputRuns += 1;
          put(step.store, hero, 'wallet', { gold: 0 });
        },
        {
          at: 5000,
          idempotencyKey: 'buy-sword-1',
          receiptResult: { paid: 999 }
        }
      );

      expect(retry.ok).toBe(true);
      if (retry.ok) {
        expect(retry.deduplicated).toBe(true);
        expect(retry.receipt).toEqual({
          hasResult: true,
          key: 'buy-sword-1',
          result: { paid: 40, remaining: 60 },
          worldTime: 1200
        });
      }
      expect(inputRuns).toBe(1);
      expect(outputCalls).toBe(0);
      expect(notifications).toEqual([]);
      expect(e2.worldTime).toBe(1200);
      expect(get(s2, hero, 'wallet')).toEqual({ gold: 60 });
      closeStore(s2);
    } finally {
      rmSync(dir, { force: true, recursive: true });
    }
  });
});
