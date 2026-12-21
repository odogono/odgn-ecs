// Runs the shared Step cases in corpus/steps (ADR 0003), as
// impl/elixir/odgn_ecs_talk/test/steps_test.exs does. The format is in
// corpus/README.md.
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, test } from 'bun:test';

import {
  defineCapability,
  fromValue,
  shape,
  type Call,
  type Value
} from '@northtalk/ts';
import { DatabaseType, createDatabase, sqliteBackend } from '@odgn/ecs-sqlite';
import { defineComponent, s } from '@odgn/ecs/component';
import {
  EPOCH_US,
  createEngine,
  instantUs,
  pruneReceipts,
  removeTimer,
  scheduleTimer,
  storedWorldTime,
  type Delivery,
  type Engine,
  type Input,
  type StepOptions,
  type StepResult
} from '@odgn/ecs/engine';
import type { StoreBackend } from '@odgn/ecs/experimental/store';
import { startRecording, type RecordingEntry } from '@odgn/ecs/inspect';
import {
  armSystems,
  begin,
  closeStore,
  commit,
  defineCollection,
  get,
  hostDelete,
  hostPut,
  hostScan,
  put,
  query,
  rollback,
  type Eid,
  type Store
} from '@odgn/ecs/store';
import { createWorld } from '@odgn/ecs/world';

import {
  RunBudgetError,
  createEcsTalk,
  location,
  outcome,
  restoreEcsTalk,
  timerCapability,
  toValue,
  type BatchDelivery,
  type EcsTalk,
  type EcsTalkCheckpoint,
  type Outcome,
  type Pending,
  type PendingCall,
  type RestoreEcsTalkOptions,
  type RunBudgetLimits,
  type WorldAccess
} from '../index';

const CORPUS = join(import.meta.dir, '../../../../../corpus');

/**
 * The files of one suite in corpus/, by name. A missing or empty suite, or a
 * file without cases, fails the run rather than passing with nothing tested.
 */
const suite = <T extends { cases: unknown[] }>(
  name: string
): [file: string, spec: T][] => {
  const dir = join(CORPUS, name);
  const files = readdirSync(dir).filter(f => f.endsWith('.json'));
  if (files.length === 0) {
    throw new Error(`corpus/${name} has no cases`);
  }
  return files.map(file => {
    const spec = JSON.parse(readFileSync(join(dir, file), 'utf8')) as T;
    if (!Array.isArray(spec.cases) || spec.cases.length === 0) {
      throw new Error(`corpus/${name}/${file} has no cases`);
    }
    return [file, spec];
  });
};

type Json = Record<string, unknown>;

type Spec = {
  cases: {
    execution_log?: unknown[][];
    expect_init_error?: 'argument_error';
    fail_first_output?: boolean;
    name: string;
    scripts?: Json[] | null;
    steps: Json[];
    world_access?: WorldAccess;
    world_time?: number;
  }[];
  components: { columns: Json[]; name: string }[];
  edl: string;
  scripts: Json[] | null;
  systems?: {
    deliver: string;
    every: number;
    name: string;
    query?: { with?: string[] };
  }[];
};

// A spec column as a Component Definition's
const columnBuilder = (col: Json) => {
  const make = {
    boolean: s.boolean,
    eid: s.entityId,
    float: s.float,
    int: s.int,
    json: s.json,
    string: s.string
  }[col.type as string];
  if (!make) {
    throw new Error(`No column type ${String(col.type)}`);
  }
  const builder = make().optional();
  return col.default === undefined
    ? builder
    : (
        builder as unknown as { default: (v: unknown) => typeof builder }
      ).default(col.default);
};

/** Each Definition-named entity's label, by id */
const labelsOf = (store: Store) =>
  new Map(
    query(store, { with: ['edl_definition'] }).map(eid => [
      eid,
      get(store, eid, 'edl_definition')!.name as string
    ])
  );

/** The ids of a Value, as the cases write them: whole numbers as numbers */
const plain = (v: Value) =>
  JSON.parse(
    JSON.stringify(fromValue(v, { maps: 'object' }), (_k, x) =>
      typeof x === 'object' && x?.constructor?.name === 'Decimal'
        ? Number(String(x))
        : x
    )
  );

// An outcome as the cases write it
const written = (o: Outcome) => {
  switch (o.kind) {
    case 'replied':
      return { replied: plain(o.value) };
    case 'vetoed':
      return { vetoed: o.reason === undefined ? null : plain(o.reason) };
    default:
      return o.kind;
  }
};

/**
 * Wraps `inner` behind only the portable `StoreBackend` contract (no `db`,
 * `isSqlite` is false), proving the adapter and Step corpus never reach into
 * SQLite.
 */
const portable = (inner: StoreBackend): StoreBackend => ({
  advanceEntityIdFloor: minId => inner.advanceEntityIdFloor(minId),
  begin: () => inner.begin(),
  close: () => inner.close(),
  commit: () => inner.commit(),
  createEntity: () => inner.createEntity(),
  define: (p, n, c) => inner.define(p, n, c),
  definition: name => inner.definition(name),
  definitions: () => inner.definitions(),
  deleteEntity: eid => inner.deleteEntity(eid),
  edl: {
    atomLineage: name => inner.edl.atomLineage(name),
    atomNames: () => inner.edl.atomNames(),
    deleteDeletedName: name => inner.edl.deleteDeletedName(name),
    deletedNames: () => inner.edl.deletedNames(),
    ensure: () => inner.edl.ensure(),
    entityLineage: eid => inner.edl.entityLineage(eid),
    hash: () => inner.edl.hash(),
    putDeletedName: (name, eid) => inner.edl.putDeletedName(name, eid),
    replaceAtoms: atoms => inner.edl.replaceAtoms(atoms),
    scriptOwners: () => inner.edl.scriptOwners(),
    setEntityLineage: (eid, bases) => inner.edl.setEntityLineage(eid, bases),
    setHash: hash => inner.edl.setHash(hash),
    setValues: (eid, values) => inner.edl.setValues(eid, values),
    syncEntityScripts: entries => inner.edl.syncEntityScripts(entries),
    values: eid => inner.edl.values(eid)
  },
  engine: {
    cancelTimer: (owner, script, name) =>
      inner.engine.cancelTimer(owner, script, name),
    deleteWaiting: id => inner.engine.deleteWaiting(id),
    ensure: () => inner.engine.ensure(),
    getReceipt: key => inner.engine.getReceipt(key),
    insertWaiting: (actor, input) => inner.engine.insertWaiting(actor, input),
    listReceipts: () => inner.engine.listReceipts(),
    listTimers: filter => inner.engine.listTimers(filter),
    listWaiting: () => inner.engine.listWaiting(),
    nextTimerAt: () => inner.engine.nextTimerAt(),
    pruneReceipts: opts => inner.engine.pruneReceipts(opts),
    putReceipt: r => inner.engine.putReceipt(r),
    removeTimer: id => inner.engine.removeTimer(id),
    restoreTimer: t => inner.engine.restoreTimer(t),
    scheduleTimer: t => inner.engine.scheduleTimer(t),
    setWorldTime: ms => inner.engine.setWorldTime(ms),
    takeWaiting: () => inner.engine.takeWaiting(),
    worldTime: () => inner.engine.worldTime()
  },
  entities: () => inner.entities(),
  exists: eid => inner.exists(eid),
  frameTime: () => inner.frameTime(),
  host: {
    collections: () => inner.host.collections(),
    count: (collection, keyType) => inner.host.count(collection, keyType),
    define: (collection, keyType) => inner.host.define(collection, keyType),
    delete: (collection, keyType, key) =>
      inner.host.delete(collection, keyType, key),
    get: (collection, keyType, key) => inner.host.get(collection, keyType, key),
    put: (collection, keyType, key, value) =>
      inner.host.put(collection, keyType, key, value),
    scan: (collection, keyType, options) =>
      inner.host.scan(collection, keyType, options)
  },
  insertEntity: eid => inner.insertEntity(eid),
  inTransaction: () => inner.inTransaction(),
  name: 'portable',
  peekChanges: () => inner.peekChanges(),
  presentState: () => inner.presentState(),
  recordSystemRun: (name, at) => inner.recordSystemRun(name, at),
  release: name => inner.release(name),
  remove: (c, eid) => inner.remove(c, eid),
  rollback: () => inner.rollback(),
  rollbackTo: name => inner.rollbackTo(name),
  savepoint: name => inner.savepoint(name),
  select: (q, selected) => inner.select(q, selected),
  setFrameTime: time => inner.setFrameTime(time),
  setWorldId: id => inner.setWorldId(id),
  systemRuns: () => inner.systemRuns(),
  takeChanges: () => inner.takeChanges(),
  worldId: () => inner.worldId(),
  write: (c, r) => inner.write(c, r)
});

const build = async (
  spec: Spec,
  kind: 'memory' | 'portable' | 'sqlite',
  caseConfig: {
    expectInitError?: 'argument_error';
    failFirstOutput?: boolean;
    scripts?: Json[] | null;
    worldAccess?: WorldAccess;
    worldTime?: number;
  } = {}
) => {
  let failFirstOutput = caseConfig.failFirstOutput ?? false;
  const defs = spec.components.map(c =>
    defineComponent({
      id: c.name,
      schema: Object.fromEntries(
        c.columns.map(col => [col.name as string, columnBuilder(col)])
      )
    })
  );
  const world = await createWorld(
    [location, ...defs],
    kind === 'memory'
      ? undefined
      : kind === 'portable'
        ? {
            backend: portable(
              sqliteBackend(await createDatabase({ type: DatabaseType.BUN }))
            )
          }
        : {
            backend: sqliteBackend(
              await createDatabase({ type: DatabaseType.BUN })
            )
          }
  );
  world.executeEDL(spec.edl);
  world.flush();
  const { store } = world;
  const names = world.getDefinitionNames();
  const id = (label: string) => {
    const eid = names.get(label);
    if (eid === undefined) {
      throw new Error(`No entity ${label}`);
    }
    return eid;
  };

  // Output goes to a transactional Host collection in the World, so a Segment
  // or Step rollback sends nothing across every backend.
  defineCollection(store, 'step_output', 'int');
  defineCollection(store, 'host_log', 'int');
  let nextSeq = 0;
  let nextLogSeq = 0;
  const followups: string[] = [];
  const onShow = (eid: Eid, text: string) => {
    nextSeq += 1;
    hostPut(store, 'step_output', nextSeq, [eid, text]);
  };
  const takeOutput = () => {
    if (failFirstOutput) {
      failFirstOutput = false;
      throw new Error('The case rejects the first Step output');
    }
    const rows = hostScan(store, 'step_output');
    for (const [key] of rows) {
      hostDelete(store, 'step_output', key);
    }
    return rows.map(([, value]) => value as [Eid, string]);
  };
  const takeLog = () => {
    const rows = hostScan(store, 'host_log');
    for (const [key] of rows) {
      hostDelete(store, 'host_log', key);
    }
    return rows.map(([, value]) => value as string);
  };

  const portCapability = (talk: EcsTalk) =>
    defineCapability(
      'port',
      {
        credit: {
          args: [shape.object(talk.entityKind), shape.number],
          cost: { fuel: 1 },
          fire: (_call, thing, amount) => {
            const eid = talk.requireCurrent(thing.native.eid);
            const current = get(store, eid, 'stats') as
              { gold?: number } | undefined;
            put(store, eid, 'stats', {
              gold: (current?.gold ?? 0) + Number(amount)
            });
          },
          mode: 'fire-and-forget',
          segmentBound: true
        },
        emitBroadcast: {
          args: [shape.text],
          cost: { fuel: 1 },
          fire: (_call, message) => {
            talk.broadcast(message);
          },
          mode: 'fire-and-forget'
        },
        prompt: {
          args: [shape.text],
          cost: { fuel: 1 },
          mode: 'suspending',
          result: shape.text,
          start: () => {}
        },
        queueFollowup: {
          args: [shape.text],
          cost: { fuel: 1 },
          fire: (_call, message) => {
            followups.push(message);
          },
          mode: 'fire-and-forget'
        },
        record: {
          args: [shape.text],
          cost: { fuel: 1 },
          fire: (_call, text) => {
            nextLogSeq += 1;
            hostPut(store, 'host_log', nextLogSeq, text);
          },
          mode: 'fire-and-forget',
          segmentBound: true
        }
      },
      { coordinator: () => talk.segmentCoordinator }
    );

  const start = (scripts: Json[]) => {
    const talk = createEcsTalk(world, {
      capabilities: [timerCapability(store), portCapability],
      limits: { fuelPerRun: 5000 },
      onShow,
      worldAccess: caseConfig.worldAccess ?? 'full'
    });
    for (const script of scripts) {
      const source = script.source as string;
      if (typeof script.atom === 'string') {
        talk.loadAtomScript(script.atom, source);
      } else if (typeof script.entity === 'string') {
        talk.loadEntityScript(id(script.entity), source);
      } else if (typeof script.script === 'string') {
        talk.loadScript(script.script, source);
      } else {
        talk.loadServiceScript(script.service as string, source);
      }
    }

    return talk;
  };
  const scripts =
    caseConfig.scripts !== undefined ? caseConfig.scripts : spec.scripts;
  const talk = scripts === null ? undefined : start(scripts);

  const steps: StepResult[] = [];
  const engineOpts = {
    onStep: (result: StepResult) => steps.push(result),
    output: takeOutput,
    // A case's System delivers its message to each entity it selects
    systems: (spec.systems ?? []).map(sys => ({
      every: sys.every,
      name: sys.name,
      query: { with: sys.query?.with ?? [] },
      run: (
        eids: unknown,
        step: { deliver: (d: Delivery<Value>) => unknown }
      ) => {
        for (const eid of eids as Eid[]) {
          step.deliver({ message: sys.deliver, to: eid });
        }
      }
    })),
    timers: {
      host: (step: { store: Store }, timer: { id: number }) => {
        removeTimer(step.store, timer);
      }
    },
    worldTime: caseConfig.worldTime ?? 0
  };
  if (caseConfig.expectInitError === 'argument_error') {
    expect(() => createEngine(store, talk, engineOpts)).toThrow(TypeError);
    expect(storedWorldTime(store)).toBe(0);
    closeStore(store);
    return undefined;
  }
  const engine = createEngine(store, talk, engineOpts);
  // Every System is armed at World time 0
  armSystems(store, spec.systems ?? [], 0);
  const restoreOpts = (extra: RestoreEcsTalkOptions = {}) => ({
    capabilities: [timerCapability(store), portCapability],
    limits: { fuelPerRun: 5000 },
    onShow,
    worldAccess: caseConfig.worldAccess ?? 'full',
    ...extra
  });
  const checkpoints = new Map<string, EcsTalkCheckpoint>();
  const pendingByTag = new Map<string, PendingCall>();
  const adoptedByTag = new Map<string, Call<unknown>>();
  return {
    adoptedByTag,
    checkpoints,
    engine,
    followups,
    id,
    pendingByTag,
    restoreOpts,
    steps,
    store,
    takeLog,
    takeOutput,
    talk,
    world
  };
};

type Built = NonNullable<Awaited<ReturnType<typeof build>>>;

const decodeArg = (built: Built, arg: unknown): Value =>
  arg && typeof arg === 'object' && '$ref' in arg
    ? built.talk!.handle(built.id((arg as { $ref: string }).$ref)).value
    : toValue(arg);

const delivery = (built: Built, d: Json): Delivery<Value> => ({
  args: ((d.args as unknown[]) ?? []).map(arg => decodeArg(built, arg)),
  asks: (d.asks as Delivery['asks']) ?? 'deliver',
  message: d.message as string,
  to: typeof d.to === 'string' ? built.id(d.to) : (d.to as { service: string })
});

const batchItem = (built: Built, d: Json): BatchDelivery => {
  const args = ((d.args as unknown[]) ?? []).map(arg => decodeArg(built, arg));
  const message = d.message as string;
  if (d.broadcast) {
    return { args, broadcast: true, message };
  }
  if (typeof d.service === 'string') {
    return { args, message, service: d.service };
  }
  if (typeof d.script === 'string') {
    return { args, message, script: d.script };
  }
  return { args, message, to: built.id(d.to as string) };
};

const ceilWorldMs = (us: bigint) => {
  const delta = us - BigInt(EPOCH_US);
  const ms = delta / 1000n;
  return Number(delta % 1000n > 0n ? ms + 1n : ms);
};

/** The answer a waiting input was given, for `answered` */
let answered: unknown;

const input = (built: Built, i: Json): Input<unknown, Value> => {
  if (i.deliver) {
    return (i.deliver as Json[]).map(d => delivery(built, d));
  }
  if (i.fail) {
    return step => {
      for (const d of i.fail as Json[]) {
        step.deliver(delivery(built, d));
      }
      step.pump();
      throw new Error("the case's input fails");
    };
  }
  if (i.decide_until_veto) {
    return async step => {
      for (const d of i.decide_until_veto as Json[]) {
        const pending = step.deliver({
          ...delivery(built, d),
          asks: 'decide'
        }) as Pending;
        step.pump();
        const o = await outcome(pending);
        if (o.kind === 'vetoed') {
          return written(o);
        }
      }
      return 'passed';
    };
  }
  if (i.ask) {
    const d = i.ask as Json;
    return async step => {
      const result = await step.ask(
        delivery(built, d),
        { input: d.message as string },
        (_s, o) => {
          answered = written(o);
          return answered;
        }
      );
      if (result === 'waiting') {
        return 'waiting';
      }
      answered = undefined;
      return result;
    };
  }
  throw new Error(`Unknown input ${JSON.stringify(i)}`);
};

const checkInspection = (built: Built, expected: Json) => {
  const labels = labelsOf(built.store);
  const talk = built.talk!;
  if ('scripts' in expected) {
    const scripts = talk.inspectScripts();
    if (scripts.status !== 'ok') {
      throw new Error('Script inspection busy between Steps');
    }
    expect(
      scripts.value.map(({ owner, script }) => [
        script,
        owner.kind,
        owner.kind === 'entity' ? labels.get(owner.id) : owner.name
      ])
    ).toEqual(expected.scripts as never);
  }
  if ('runs' in expected) {
    const runs = talk.inspectActiveRuns();
    if (runs.status !== 'ok') {
      throw new Error('Run inspection busy between Steps');
    }
    expect(talk.inspectActiveRuns()).toEqual(runs);
    expect(
      runs.value.map(({ id, receiver, script, service, status }) => [
        id,
        script,
        status,
        receiver ? labels.get(receiver.id) : null,
        service
      ])
    ).toEqual(expected.runs as never);
  }
};

const checkStep = (built: Built, exp: Json, result: StepResult) => {
  const got = answered;
  answered = undefined;
  if (!result.ok) {
    expect(exp.error, `the Step failed: ${String(result.error)}`).toBe(true);
  } else {
    expect(exp.error, 'the Step committed').toBeUndefined();
    const labels = labelsOf(built.store);
    const out = result.output;
    const actual: Json = {
      answered: got,
      changes: out.changes.map(([eid, name, kind, data]) => [
        labels.get(eid),
        name,
        kind,
        data
      ]),
      deduplicated: result.deduplicated,
      output: ((out.output as [Eid, string][] | undefined) ?? []).map(
        ([eid, text]) => [labels.get(eid), text]
      ),
      receipt: result.receipt
        ? {
            has_result: result.receipt.hasResult,
            key: result.receipt.key,
            ...(result.receipt.hasResult
              ? { result: result.receipt.result }
              : {}),
            world_time: result.receipt.worldTime
          }
        : undefined,
      result: out.result,
      stored_world_time: storedWorldTime(built.store),
      world_time: out.world_time
    };
    for (const key of Object.keys(actual)) {
      if (key in exp) {
        expect([key, actual[key]]).toEqual([key, exp[key]]);
      }
    }
  }
  for (const [label, components] of Object.entries(
    (exp.world as Record<string, Json>) ?? {}
  )) {
    for (const [name, data] of Object.entries(components)) {
      expect([
        label,
        name,
        get(built.store, built.id(label), name) ?? null
      ]).toEqual([label, name, data] as never);
    }
  }
};

const checkDeadline = (engine: Engine<Value>, holder: Json) => {
  if ('next_deadline' in holder) {
    expect(['next_deadline', engine.nextDeadline() ?? null]).toEqual([
      'next_deadline',
      holder.next_deadline
    ] as never);
  }
};

const executionRow = (entry: RecordingEntry): unknown[] => {
  const { sequence, type } = entry;
  switch (entry.type) {
    case 'system':
      expect(entry.transactional).toBe(true);
      return [
        sequence,
        type,
        entry.name,
        entry.timeSource,
        entry.at,
        entry.context,
        entry.matched
      ];
    case 'outcome':
      return [
        sequence,
        type,
        entry.execution,
        entry.outcome === 'fulfilled' ? 'success' : entry.outcome
      ];
    case 'transaction':
      return [sequence, type, entry.execution, entry.outcome, entry.commit];
    case 'change':
      return [sequence, type, entry.component, entry.commit];
  }
};

for (const kind of ['sqlite', 'memory', 'portable'] as const) {
  for (const [file, spec] of suite<Spec>('steps')) {
    describe(`${kind} steps/${file}`, () => {
      const cases = spec.cases.flatMap(c => {
        const steps = c.steps.filter(s => !('inspect' in s));
        return steps.length === c.steps.length
          ? [c]
          : [c, { ...c, name: c.name + ' (without inspection)', steps }];
      });
      for (const c of cases) {
        test(c.name, async () => {
          const built = await build(spec, kind, {
            expectInitError: c.expect_init_error,
            failFirstOutput: c.fail_first_output,
            scripts: c.scripts,
            worldAccess: c.world_access,
            worldTime: c.world_time
          });
          if (!built) {
            return;
          }
          const recording =
            c.execution_log && startRecording(built.store, { systems: true });
          answered = undefined;
          for (const s of c.steps) {
            if ('inspect' in s) {
              checkInspection(built, s.inspect as Json);
            } else if ('step' in s) {
              const stepOpts: StepOptions = {};
              if (s.at !== undefined) {
                stepOpts.at = s.at as number;
              }
              if (s.idempotency_key !== undefined) {
                stepOpts.idempotencyKey = s.idempotency_key as string;
              }
              if ('receipt_result' in s) {
                stepOpts.receiptResult =
                  s.receipt_result as StepOptions['receiptResult'];
              }
              const exp = s.expect as Json;
              if (exp.argument_error) {
                await expect(
                  built.engine.step(input(built, s.step as Json), stepOpts)
                ).rejects.toThrow(TypeError);
                expect(built.steps.splice(0)).toEqual([]);
                if ('world_time' in exp) {
                  expect(built.engine.worldTime).toBe(exp.world_time as number);
                }
                if ('stored_world_time' in exp) {
                  expect(storedWorldTime(built.store)).toBe(
                    exp.stored_world_time as number
                  );
                }
              } else {
                const result = await built.engine.step(
                  input(built, s.step as Json),
                  stepOpts
                );
                const emitted = built.steps.splice(0);
                if (result.ok && result.deduplicated) {
                  expect(emitted.length).toBe(0);
                }
                checkStep(built, exp, result);
                checkDeadline(built.engine, exp);
              }
            } else if ('schedule_timer' in s) {
              const entry = s.schedule_timer as Json;
              const exp = (s.expect as Json | undefined) ?? {};
              const owner = built.id(entry.owner as string);
              const timer = {
                at: entry.at as number,
                message: entry.message as string,
                name: entry.name as string,
                owner,
                script: entry.script as string
              };
              if (exp.argument_error) {
                expect(() => scheduleTimer(built.store, timer)).toThrow(
                  TypeError
                );
              } else {
                scheduleTimer(built.store, timer);
              }
              checkDeadline(built.engine, exp);
            } else if ('load_script' in s) {
              const entry = s.load_script as Json;
              const exp = (s.expect as Json | undefined) ?? {};
              let failed: unknown;
              try {
                built.talk!.loadScript(
                  entry.script as string,
                  entry.source as string
                );
              } catch (error) {
                failed = error;
              }
              if (exp.error) {
                expect(failed, 'load_script should have failed').toBeDefined();
              } else {
                expect(failed, `load_script failed: ${String(failed)}`).toBe(
                  undefined
                );
              }
            } else if ('batch' in s) {
              const exp = (s.expect as Json | undefined) ?? {};
              const at = (s.at as number | undefined) ?? 0;
              let failed: unknown;
              let nextDeadline: bigint | undefined;
              begin(built.store);
              try {
                const items = (s.batch as Json[]).map(item =>
                  batchItem(built, item)
                );
                const rawBudget = s.budget as
                  { fuel?: number; host_sends?: number } | undefined;
                const budget: RunBudgetLimits | undefined = rawBudget
                  ? {
                      ...(rawBudget.fuel === undefined
                        ? {}
                        : { fuel: rawBudget.fuel }),
                      ...(rawBudget.host_sends === undefined
                        ? {}
                        : { hostSends: rawBudget.host_sends })
                    }
                  : undefined;
                const result = built.talk!.deliverBatch(
                  items,
                  BigInt(instantUs(at)),
                  {
                    between: () => {
                      const pending = built.followups.splice(0);
                      for (const message of pending) {
                        built.talk!.broadcast(message);
                      }
                      return pending.length > 0;
                    },
                    ...(budget ? { budget } : {})
                  }
                );
                nextDeadline = result.nextDeadline;
                commit(built.store);
              } catch (error) {
                rollback(built.store);
                failed = error;
              }
              if (exp.error) {
                expect(failed, 'batch should have failed').toBeDefined();
                if ('fault_reason' in exp) {
                  expect(failed).toBeInstanceOf(RunBudgetError);
                  expect((failed as RunBudgetError).reason as string).toBe(
                    exp.fault_reason as string
                  );
                }
                if ('max_fuel_used' in exp) {
                  expect(failed).toBeInstanceOf(RunBudgetError);
                  expect(
                    (failed as RunBudgetError).fuelUsed
                  ).toBeLessThanOrEqual(exp.max_fuel_used as number);
                }
              } else {
                expect(failed, `batch failed: ${String(failed)}`).toBe(
                  undefined
                );
              }
              if ('stopped' in exp) {
                expect(built.talk!.isStopped).toBe(exp.stopped as boolean);
              }
              if ('log' in exp) {
                expect(built.takeLog()).toEqual(exp.log as string[]);
              }
              if ('output' in exp) {
                const labels = labelsOf(built.store);
                expect(
                  built
                    .takeOutput()
                    .map(([eid, text]) => [labels.get(eid), text])
                ).toEqual(exp.output as [string, string][]);
              }
              if ('next_deadline' in exp) {
                expect(
                  nextDeadline === undefined ? null : ceilWorldMs(nextDeadline)
                ).toEqual(exp.next_deadline as number | null);
              }
              for (const [label, components] of Object.entries(
                (exp.world as Record<string, Json>) ?? {}
              )) {
                for (const [name, data] of Object.entries(components)) {
                  expect([
                    label,
                    name,
                    get(built.store, built.id(label), name) ?? null
                  ]).toEqual([label, name, data] as never);
                }
              }
            } else if ('save' in s) {
              const name = s.save as string;
              const exp = (s.expect as Json | undefined) ?? {};
              let failed: unknown;
              try {
                built.checkpoints.set(name, built.talk!.save());
              } catch (error) {
                failed = error;
              }
              if (exp.error) {
                expect(failed, 'save should have failed').toBeDefined();
              } else {
                expect(failed, `save failed: ${String(failed)}`).toBe(
                  undefined
                );
              }
            } else if ('restore' in s) {
              const name = s.restore as string;
              const exp = (s.expect as Json | undefined) ?? {};
              const cp = built.checkpoints.get(name)!;
              let failed: unknown;
              let restored: ReturnType<typeof restoreEcsTalk> | undefined;
              try {
                restored = restoreEcsTalk(
                  built.world,
                  cp,
                  built.restoreOpts({
                    ...(s.on_mismatch !== undefined
                      ? {
                          onMismatch:
                            s.on_mismatch as RestoreEcsTalkOptions['onMismatch']
                        }
                      : {}),
                    ...(s.allow_loss !== undefined
                      ? { allowLoss: s.allow_loss as boolean }
                      : {}),
                    ...(s.keep_mailbox !== undefined
                      ? { keepMailbox: s.keep_mailbox as boolean }
                      : {}),
                    ...(s.scripts !== undefined
                      ? { scripts: s.scripts as Record<string, string> }
                      : {})
                  })
                );
              } catch (error) {
                failed = error;
              }
              if (exp.error) {
                expect(failed, 'restore should have failed').toBeDefined();
              } else {
                expect(failed, `restore failed: ${String(failed)}`).toBe(
                  undefined
                );
                built.talk = restored!.talk;
                built.pendingByTag.clear();
                built.adoptedByTag.clear();
                const tags: string[] = [];
                for (const p of restored!.pending) {
                  const tag = String(fromValue(p.args[0]!));
                  built.pendingByTag.set(tag, p);
                  tags.push(tag);
                }
                if ('pending' in exp) {
                  expect(tags).toEqual(exp.pending as string[]);
                }
                if ('reloaded' in exp) {
                  expect(restored!.reloaded).toEqual(exp.reloaded as string[]);
                }
              }
            } else if ('settle' in s) {
              for (const entry of s.settle as Json[]) {
                const tag = entry.tag as string;
                const pending = built.pendingByTag.get(tag)!;
                if (entry.adopt) {
                  const call = built.talk!.settle(pending.id, { adopt: true });
                  if (call) {
                    built.adoptedByTag.set(tag, call);
                  }
                } else {
                  built.talk!.settle(pending.id, {
                    answer: toValue(entry.answer)
                  });
                }
              }
            } else if ('answer_adopted' in s) {
              const entry = s.answer_adopted as Json;
              const call = built.adoptedByTag.get(entry.tag as string)!;
              call.answer(toValue(entry.answer));
            } else if ('pump' in s) {
              const exp = (s.expect as Json | undefined) ?? {};
              const at = s.pump as number;
              let failed: unknown;
              begin(built.store);
              try {
                built.talk!.pumpUntilIdle(BigInt(instantUs(at)));
                commit(built.store);
              } catch (error) {
                rollback(built.store);
                failed = error;
              }
              if (exp.error) {
                expect(failed, 'pump should have failed').toBeDefined();
              } else {
                expect(failed, `pump failed: ${String(failed)}`).toBe(
                  undefined
                );
              }
              if ('log' in exp) {
                expect(built.takeLog()).toEqual(exp.log as string[]);
              }
              for (const [label, components] of Object.entries(
                (exp.world as Record<string, Json>) ?? {}
              )) {
                for (const [name, data] of Object.entries(components)) {
                  expect([
                    label,
                    name,
                    get(built.store, built.id(label), name) ?? null
                  ]).toEqual([label, name, data] as never);
                }
              }
            } else if ('prune_receipts' in s) {
              const raw = s.prune_receipts as Json;
              const pruned = pruneReceipts(built.store, {
                ...(raw.keys === undefined
                  ? {}
                  : { keys: raw.keys as string[] }),
                ...(raw.before_world_time === undefined
                  ? {}
                  : { beforeWorldTime: raw.before_world_time as number })
              });
              if ('expect' in s) {
                expect(pruned).toBe(s.expect as number);
              }
            } else if (
              !Array.isArray(s.expect) &&
              (s.expect as Json).argument_error
            ) {
              const exp = s.expect as Json;
              await expect(
                built.engine.advance(s.advance as number)
              ).rejects.toThrow(TypeError);
              expect(built.steps.splice(0)).toEqual([]);
              if ('world_time' in exp) {
                expect(built.engine.worldTime).toBe(exp.world_time as number);
              }
              if ('stored_world_time' in exp) {
                expect(storedWorldTime(built.store)).toBe(
                  exp.stored_world_time as number
                );
              }
            } else {
              await built.engine.advance(s.advance as number);
              const ran = built.steps.splice(0);
              const expected = s.expect as Json[];
              expect(ran.length, `advance ${String(s.advance)}`).toBe(
                expected.length
              );
              ran.forEach((result, i) =>
                checkStep(built, expected[i]!, result)
              );
              if ('world_time' in s) {
                expect(built.engine.worldTime).toBe(s.world_time as number);
              }
              if ('stored_world_time' in s) {
                expect(storedWorldTime(built.store)).toBe(
                  s.stored_world_time as number
                );
              }
              checkDeadline(built.engine, s);
            }
          }
          closeStore(built.store);
          if (c.execution_log) {
            if (recording?.status !== 'ok') {
              throw new Error('Recording busy before first Step');
            }
            const page = recording.value.read({
              limit: c.execution_log.length + 1
            });
            expect(page.status).toBe('detached');
            expect(page.evicted).toBe(0);
            expect(page.records.map(executionRow)).toEqual(c.execution_log);
          }
        });
      }
    });
  }
}
