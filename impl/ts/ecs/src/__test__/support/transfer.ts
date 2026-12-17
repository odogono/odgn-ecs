import { describe, expect, test } from 'bun:test';

import {
  listReceipts,
  scheduleTimer,
  storedWorldTime,
  takeWaiting
} from '../../engine';
import { startRecording } from '../../inspect';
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
} from '../../store';
import type { CorpusBackend } from './backends';
import { suite } from './corpus';

type TransferSpec = {
  cases: TransferCase[];
};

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
    try {
      const { ids: previousIds, lastTimer } = populate(
        dest,
        c.destination ?? {}
      );
      // A live timer always has an owner, which alone would also block transfer.
      if (c.destination?.timers?.length) {
        expect(dest.backend.presentState().timers).toBe(true);
      }
      if (c.non_empty_destination) {
        createEntity(dest);
      }

      const started = startRecording(dest);
      if (started.status !== 'ok') {
        throw new Error('unexpected busy destination');
      }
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
        expect(started.value.read()).toMatchObject({
          records: [],
          status: 'active'
        });
        expect(snapshotWorld(dest)).toEqual(before);
        return;
      }

      const out = execute();
      expect(started.value.read()).toMatchObject({
        records: [],
        status: 'detached'
      });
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

      // A previously used Empty World retains its own allocation counter.
      const nextEid = createEntity(target);
      expect(nextEid).toBe(
        Math.max(ids.get(exp.next_eid_after)!, ...previousIds.values()) + 1
      );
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

export const transferCases = (backend: CorpusBackend) => {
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
};
