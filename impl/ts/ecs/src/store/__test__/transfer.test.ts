import { describe, expect, test } from 'bun:test';

import { backends, type CorpusBackend } from '../../__test__/support/backends';
import { suite } from '../../__test__/support/corpus';
import { defineComponent, s } from '../../component';
import { executeEDL, migrateEDL } from '../../edl';
import {
  createEngine,
  listReceipts,
  scheduleTimer,
  storedWorldTime,
  takeWaiting
} from '../../engine';
import { createWorld } from '../../world';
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
} from '../index';

type TransferSpec = {
  cases: TransferCase[];
};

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
      ).toEqual(
        exp.timers.map(t => ({
          ...t,
          owner: ids.get(t.owner)!
        }))
      );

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

      // Creating a new entity after transfer allocates strictly after max preserved ID
      const nextEid = createEntity(target);
      expect(nextEid).toBe(ids.get(exp.next_eid_after)! + 1);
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

describe('World transfer details (memory)', () => {
  test('preserves EDL history and excludes pending World writes', async () => {
    const described = defineComponent({
      id: 'described' as const,
      schema: { name: s.string() }
    });
    const source = await createWorld([described]);
    executeEDL(
      source,
      `
      atom room { described { name: "Room" } }
      entity hall : room { described { name: "Hall" } }
      `
    );
    source.flush();

    // Pending uncommitted write in World proxy must NOT enter snapshot
    const hall = source.query({ with: ['described'] })!;
    hall.described.name = 'Unflushed';

    const snap = snapshotWorld(source.store);
    const { store: restoredStore } = restoreWorld(snap, undefined, {
      writerGeneration: 2
    });
    const restored = await createWorld([described], {
      backend: restoredStore.backend
    });

    expect(get(restored.store, hall.id, 'described')).toEqual({ name: 'Hall' });
    expect(restored.getAtomLineage('room')).toEqual([]);
    expect(restored.getEntityLineage(hall.id)).toEqual(['room']);
    expect(restored.getDefinitionNames().get('hall')).toBe(hall.id);

    // EDL Migration still recognises live vs EDL state on the restored World
    const plan = migrateEDL(
      restored,
      `
      atom room { described { name: "Room" } }
      entity hall : room { described { name: "Grand Hall" } }
      `
    );
    expect(plan.updated).toHaveLength(1);
    expect(get(restored.store, hall.id, 'described')).toEqual({
      name: 'Grand Hall'
    });

    await source.close();
    await restored.close();
  });

  test('Restore limits deduplication to receipts in saved state; Fork clears receipts', async () => {
    const wallet = component('wallet', [
      { default: 0, name: 'gold', type: 'int' }
    ]);
    const source = await backends[0]!.open();
    define(source, wallet);
    const hero = createEntity(source);
    put(source, hero, 'wallet', { gold: 100 });

    const eng1 = createEngine(source);
    await eng1.step(step => put(step.store, hero, 'wallet', { gold: 80 }), {
      at: 100,
      idempotencyKey: 'k-before',
      receiptResult: 'before'
    });

    const backup = snapshotWorld(source);

    // A later Step commits after the backup
    await eng1.step(step => put(step.store, hero, 'wallet', { gold: 50 }), {
      at: 200,
      idempotencyKey: 'k-after',
      receiptResult: 'after'
    });

    // Restore from backup: k-before deduplicates, k-after is NOT in saved state
    const { store: restored } = restoreWorld(backup, undefined, {
      writerGeneration: 2
    });
    const engR = createEngine(restored);
    const rBefore = await engR.step(
      () => {
        throw new Error('must not re-run');
      },
      { idempotencyKey: 'k-before' }
    );
    expect(rBefore.ok && rBefore.deduplicated).toBe(true);

    let ranAfter = 0;
    const rAfter = await engR.step(
      () => {
        ranAfter += 1;
      },
      { at: 300, idempotencyKey: 'k-after' }
    );
    expect(rAfter.ok && !rAfter.deduplicated && ranAfter === 1).toBe(true);

    // Fork from backup: even k-before is cleared and executes fresh
    const forked = forkWorld(backup);
    const engF = createEngine(forked);
    let ranFork = 0;
    const rFork = await engF.step(
      () => {
        ranFork += 1;
      },
      { at: 300, idempotencyKey: 'k-before' }
    );
    expect(rFork.ok && !rFork.deduplicated && ranFork === 1).toBe(true);

    closeStore(source);
    closeStore(restored);
    closeStore(forked);
  });

  test('validates snapshot engine records before writing to destination', async () => {
    const source = await backends[0]!.open();
    const snap = snapshotWorld(source);
    snap.engine.receipts.push({
      hasResult: false,
      key: '',
      worldTime: 0
    });
    let code: string | undefined;
    try {
      restoreWorld(snap, undefined, { writerGeneration: 2 });
    } catch (error) {
      code = (error as StoreError).code;
    }
    expect(code).toBe('invalid_value');
    closeStore(source);
  });

  test('failed Restore rolls back destination World ID and leaves destination empty', async () => {
    const source = await backends[0]!.open();
    define(source, component('tag', [{ name: 'label', type: 'string' }]));
    const eid = createEntity(source);
    put(source, eid, 'tag', { label: 'ok' });
    const snap = snapshotWorld(source);
    // Corrupt a component row so loadSnapshot fails mid-transaction after setWorldId
    snap.data.tag = [[eid, { label: 123 as unknown as string }]];

    const dest = await backends[0]!.open();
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

    closeStore(source);
    closeStore(dest);
  });
});
