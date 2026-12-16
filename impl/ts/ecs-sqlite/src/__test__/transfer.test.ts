import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, test } from 'bun:test';

import {
  createEngine,
  listReceipts,
  scheduleTimer,
  storedWorldTime,
  takeWaiting
} from '@odgn/ecs/engine';
import {
  begin,
  closeStore,
  component,
  createEntity,
  define,
  defineCollection,
  deleteEntity,
  entities,
  forkWorld,
  get,
  hostCollections,
  hostPut,
  hostScan,
  memoryBackend,
  put,
  restoreWorld,
  rollback,
  snapshotWorld,
  takeChanges,
  worldId,
  type ColumnInput,
  type Data,
  type Eid,
  type HostKey,
  type HostKeyType,
  type StoreError
} from '@odgn/ecs/store';

import {
  DatabaseType,
  createDatabase,
  openSqliteStore,
  sqliteBackend,
  sqliteDb
} from '../index';
import { backends, type CorpusBackend } from './support/backends';
import { suite } from './support/corpus';

type TransferSpec = { cases: TransferCase[] };
type TransferCase = {
  clear_host_collections?: string[];
  expect?: {
    abandoned_waiting: { actor: string | null; input: string }[];
    changes_empty: boolean;
    entities: string[];
    host_collections: Record<
      string,
      { items: [HostKey, unknown][]; key_type: HostKeyType }
    >;
    next_eid_after: string;
    receipts: {
      has_result: boolean;
      key: string;
      result?: unknown;
      world_time: number;
    }[];
    same_world_id: boolean;
    system_runs: Record<string, number>;
    timers: {
      args: string;
      at: number;
      message: string;
      name: string;
      owner: string;
      script: string;
    }[];
    world_time: number;
  };
  expect_error?: string;
  mode: 'fork' | 'restore';
  name: string;
  non_empty_destination?: boolean;
  open_transaction?: boolean;
  setup: {
    components: {
      buildable?: boolean;
      columns: ColumnInput[];
      name: string;
      play_state?: boolean;
    }[];
    delete?: string[];
    entities: { components?: Record<string, Data>; id: string }[];
    host_collections?: Record<
      string,
      { items: [HostKey, unknown][]; key_type: HostKeyType }
    >;
    receipts?: {
      has_result: boolean;
      key: string;
      result?: unknown;
      world_time: number;
    }[];
    system_runs?: Record<string, number>;
    timers?: {
      args: string;
      at: number;
      message: string;
      name: string;
      owner: string;
      script: string;
    }[];
    waiting?: { actor: string | null; input: string }[];
    world_time?: number;
  };
  writer_generation?: number;
};

const resolveRefs = (val: unknown, ids: Map<string, Eid>): unknown => {
  if (val && typeof val === 'object' && !Array.isArray(val)) {
    const obj = val as Record<string, unknown>;
    if ('$ref' in obj && typeof obj.$ref === 'string') {
      return ids.get(obj.$ref)!;
    }
    return Object.fromEntries(
      Object.entries(obj).map(([k, v]) => [k, resolveRefs(v, ids)])
    );
  }
  return val;
};

const runCase = async (backend: CorpusBackend, c: TransferCase) => {
  const source = await backend.open();
  const ids = new Map<string, Eid>();
  try {
    for (const comp of c.setup.components) {
      define(
        source,
        component(comp.name, comp.columns, comp.play_state, comp.buildable)
      );
    }
    for (const e of c.setup.entities) {
      const eid = createEntity(source);
      ids.set(e.id, eid);
      for (const [name, data] of Object.entries(e.components ?? {})) {
        put(source, eid, name, resolveRefs(data, ids) as Data);
      }
    }
    for (const del of c.setup.delete ?? []) {
      deleteEntity(source, ids.get(del)!);
    }
    for (const [name, at] of Object.entries(c.setup.system_runs ?? {})) {
      source.backend.recordSystemRun(name, at);
    }
    for (const [name, col] of Object.entries(c.setup.host_collections ?? {})) {
      defineCollection(source, name, col.key_type);
      for (const [k, v] of col.items) {
        hostPut(source, name, k, v);
      }
    }
    if (
      c.setup.world_time !== undefined ||
      (c.setup.timers?.length ?? 0) > 0 ||
      (c.setup.waiting?.length ?? 0) > 0 ||
      (c.setup.receipts?.length ?? 0) > 0
    ) {
      source.backend.engine.ensure();
      if (c.setup.world_time !== undefined) {
        source.backend.engine.setWorldTime(c.setup.world_time);
      }
      for (const t of c.setup.timers ?? []) {
        scheduleTimer(source, {
          args: t.args,
          at: t.at,
          message: t.message,
          name: t.name,
          owner: ids.get(t.owner)!,
          script: t.script
        });
      }
      for (const w of c.setup.waiting ?? []) {
        source.backend.engine.insertWaiting(
          w.actor === null ? null : ids.get(w.actor)!,
          w.input
        );
      }
      for (const r of c.setup.receipts ?? []) {
        source.backend.engine.putReceipt({
          hasResult: r.has_result,
          key: r.key,
          ...(r.has_result ? { result: r.result } : {}),
          worldTime: r.world_time
        });
      }
    }
    if (c.open_transaction) {
      begin(source);
    }

    const dest = await backend.open();
    if (c.non_empty_destination) {
      createEntity(dest);
    }

    try {
      const execute = () => {
        const snap = snapshotWorld(source);
        if (c.mode === 'restore') {
          return {
            kind: 'restore' as const,
            res: restoreWorld(snap, dest, {
              writerGeneration: c.writer_generation as number
            })
          };
        }
        const transforms = c.clear_host_collections
          ? Object.fromEntries(
              c.clear_host_collections.map(name => [name, 'clear' as const])
            )
          : undefined;
        return {
          kind: 'fork' as const,
          store: forkWorld(snap, dest, {
            ...(transforms ? { transformHostCollections: transforms } : {})
          })
        };
      };

      if (c.expect_error) {
        let code: string | undefined;
        try {
          execute();
        } catch (error) {
          code = (error as StoreError).code;
        }
        expect(code).toBe(c.expect_error);
        return;
      }

      const out = execute();
      const target = out.kind === 'restore' ? out.res.store : out.store;
      const exp = c.expect!;

      if (exp.same_world_id) {
        expect(worldId(target)).toBe(worldId(source));
      } else {
        expect(worldId(target)).not.toBe(worldId(source));
      }
      expect(entities(target)).toEqual(exp.entities.map(l => ids.get(l)!));
      expect(storedWorldTime(target)).toBe(exp.world_time);
      expect(Object.fromEntries(target.backend.systemRuns())).toEqual(
        exp.system_runs
      );
      expect(
        target.backend.engine.listTimers().map(t => ({
          args: t.args,
          at: t.at,
          message: t.message,
          name: t.name,
          owner: t.owner,
          script: t.script
        }))
      ).toEqual(exp.timers.map(t => ({ ...t, owner: ids.get(t.owner)! })));

      const expectedWaiting = exp.abandoned_waiting.map(w => ({
        actor: w.actor === null ? null : ids.get(w.actor)!,
        input: w.input
      }));
      expect(
        takeWaiting(target).map(({ actor, input }) => ({ actor, input }))
      ).toEqual(expectedWaiting);
      expect(Object.fromEntries(hostCollections(target))).toEqual(
        Object.fromEntries(
          Object.entries(exp.host_collections).map(([k, v]) => [k, v.key_type])
        )
      );
      for (const [name, col] of Object.entries(exp.host_collections)) {
        expect(hostScan(target, name)).toEqual(col.items);
      }
      expect(listReceipts(target)).toEqual(
        exp.receipts.map(r => ({
          hasResult: r.has_result,
          key: r.key,
          ...(r.has_result ? { result: r.result } : {}),
          worldTime: r.world_time
        }))
      );
      if (exp.changes_empty) {
        expect(takeChanges(target)).toEqual([]);
      }
      expect(createEntity(target)).toBe(ids.get(exp.next_eid_after)! + 1);
    } finally {
      closeStore(dest);
    }
  } finally {
    if (c.open_transaction) {
      rollback(source);
    }
    closeStore(source);
  }
};

for (const backend of backends) {
  describe(`${backend.name} > transfer corpus`, () => {
    for (const [file, spec] of suite<TransferSpec>('transfer')) {
      describe(file, () => {
        for (const c of spec.cases) {
          test(c.name, () => runCase(backend, c));
        }
      });
    }
  });
}

describe('SQLite ↔ memory transfer and custom SQL table mappings', () => {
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
