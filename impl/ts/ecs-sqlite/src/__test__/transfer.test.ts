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
  commit,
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
  type Store,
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
  destination?: Partial<TransferCase['setup']>;
  expect?: {
    abandoned_waiting: { actor: string | null; input: string }[];
    changes_empty: boolean;
    entities: string[];
    get?: [string, string, Data][];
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
    edl_hash?: string;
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
    retired_timers?: number;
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

const timer = {
  args: '[]',
  at: 10,
  message: 'fire',
  name: 'timer',
  script: 'test'
};
const populate = (source: Store, setup: Partial<TransferCase['setup']>) => {
  const ids = new Map<string, Eid>();
  let lastTimer = 0;
  if (setup.retired_timers) {
    source.backend.engine.ensure();
    const owner = createEntity(source);
    for (let i = 0; i < setup.retired_timers; i++) {
      lastTimer = scheduleTimer(source, { ...timer, owner });
    }
    deleteEntity(source, owner);
  }
  if (setup.edl_hash !== undefined) {
    source.backend.edl.ensure();
    source.backend.edl.setHash(setup.edl_hash);
  }
  for (const comp of setup.components ?? []) {
    define(
      source,
      component(comp.name, comp.columns, comp.play_state, comp.buildable)
    );
  }
  for (const e of setup.entities ?? []) {
    const eid = createEntity(source);
    ids.set(e.id, eid);
    for (const [name, data] of Object.entries(e.components ?? {})) {
      put(source, eid, name, resolveRefs(data, ids) as Data);
    }
  }
  for (const del of setup.delete ?? []) {
    deleteEntity(source, ids.get(del)!);
  }
  for (const [name, at] of Object.entries(setup.system_runs ?? {})) {
    source.backend.recordSystemRun(name, at);
  }
  for (const [name, col] of Object.entries(setup.host_collections ?? {})) {
    defineCollection(source, name, col.key_type);
    for (const [k, v] of col.items) {
      hostPut(source, name, k, v);
    }
  }
  if (
    setup.world_time !== undefined ||
    (setup.timers?.length ?? 0) > 0 ||
    (setup.waiting?.length ?? 0) > 0 ||
    (setup.receipts?.length ?? 0) > 0
  ) {
    source.backend.engine.ensure();
    if (setup.world_time !== undefined) {
      source.backend.engine.setWorldTime(setup.world_time);
    }
    for (const t of setup.timers ?? []) {
      scheduleTimer(source, {
        args: t.args,
        at: t.at,
        message: t.message,
        name: t.name,
        owner: ids.get(t.owner)!,
        script: t.script
      });
    }
    for (const w of setup.waiting ?? []) {
      source.backend.engine.insertWaiting(
        w.actor === null ? null : ids.get(w.actor)!,
        w.input
      );
    }
    for (const r of setup.receipts ?? []) {
      source.backend.engine.putReceipt({
        hasResult: r.has_result,
        key: r.key,
        ...(r.has_result ? { result: r.result } : {}),
        worldTime: r.world_time
      });
    }
  }
  return { ids, lastTimer };
};
const runCase = async (backend: CorpusBackend, c: TransferCase) => {
  const source = await backend.open();
  try {
    const { ids } = populate(source, c.setup);
    if (c.open_transaction) {
      begin(source);
    }

    const dest = await backend.open();
    const { lastTimer } = populate(dest, c.destination ?? {});
    // A live timer always has an owner, which alone would also block transfer.
    if (c.destination?.timers?.length) {
      expect(dest.backend.presentState().timers).toBe(true);
    }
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
        const before = snapshotWorld(dest);
        let code: string | undefined;
        try {
          execute();
        } catch (error) {
          code = (error as StoreError).code;
        }
        expect(code).toBe(c.expect_error);
        expect(snapshotWorld(dest)).toEqual(before);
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
      for (const [label, name, data] of exp.get ?? []) {
        expect(get(target, ids.get(label)!, name)).toEqual(
          resolveRefs(data, ids) as Data
        );
      }
      const timerIds = source.backend.engine.listTimers().map(t => t.id);
      expect(target.backend.engine.listTimers().map(t => t.id)).toEqual(
        timerIds
      );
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
      if (timerIds.length) {
        expect(
          scheduleTimer(target, {
            ...timer,
            owner: ids.get(exp.next_eid_after)!
          })
        ).toBeGreaterThan(Math.max(lastTimer, ...timerIds));
      }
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
    test('Fork leaves a transaction opened by the Host callback for the Host to commit', async () => {
      const dest = await backend.open();
      try {
        const snap = snapshotWorld(dest);
        expect(() =>
          forkWorld(snap, dest, {
            transformHostCollections: host => {
              begin(dest);
              createEntity(dest);
              return host;
            }
          })
        ).toThrow(expect.objectContaining({ code: 'uncommitted_transaction' }));
        expect(dest.backend.inTransaction()).toBe(true);
        commit(dest);
        expect(entities(dest)).toEqual([1]);
        expect(worldId(dest)).toBe(snap.worldId);
      } finally {
        closeStore(dest);
      }
    });

    test('Fork rechecks the destination without undoing or repeating a Host write', async () => {
      const source = await backend.open();
      const dest = await backend.open();
      try {
        const id = worldId(dest);
        let calls = 0;
        const fork = () =>
          forkWorld(snapshotWorld(source), dest, {
            transformHostCollections: host => {
              calls++;
              createEntity(dest);
              return host;
            }
          });
        expect(fork).toThrow(
          expect.objectContaining({ code: 'lossy_transfer' })
        );
        expect(worldId(dest)).toBe(id);
        expect(entities(dest)).toEqual([1]);
        expect(fork).toThrow(
          expect.objectContaining({ code: 'lossy_transfer' })
        );
        expect(calls).toBe(1);
      } finally {
        closeStore(source);
        closeStore(dest);
      }
    });
    test('accepts zero Frame time and refuses non-zero Frame time', async () => {
      const source = await backend.open();
      const dest = await backend.open();
      try {
        const snap = snapshotWorld(source);
        const id = worldId(dest);
        dest.backend.setFrameTime(1);
        expect(() => restoreWorld(snap, dest, { writerGeneration: 1 })).toThrow(
          expect.objectContaining({ code: 'lossy_transfer' })
        );
        expect(worldId(dest)).toBe(id);
        expect(dest.backend.frameTime()).toBe(1);
        dest.backend.setFrameTime(0);
        restoreWorld(snap, dest, { writerGeneration: 1 });
        expect(worldId(dest)).toBe(snap.worldId);
      } finally {
        closeStore(source);
        closeStore(dest);
      }
    });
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
