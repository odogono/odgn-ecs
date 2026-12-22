// The interchange stages on the TypeScript libraries. elixir.exs runs the
// same stages on the Elixir ones, step for step, and README.md lists them.
// Each stage opens a World file, does its part, closes it and returns a
// report as JSON, which run.ts compares across languages.
//
// The inputs are the extraction baseline's (spec/ecs-baseline/inputs): the
// first two stages are the baseline scenario, so a candidate's files can be
// checked against the pre-extraction ones.
import {
  createDatabase,
  sqliteBackend,
  sqliteDb,
  type DatabaseType
} from '@odgn/ecs-sqlite';
import {
  createEcsTalk,
  location,
  timerCapability,
  toValue
} from '@odgn/ecs-talk';
import { defineComponent, s } from '@odgn/ecs/component';
import { migrateEDL } from '@odgn/ecs/edl';
import {
  createEngine,
  ensureTables,
  listReceipts,
  storedWorldTime,
  takeWaiting,
  timersOf,
  type Step,
  type StepResult
} from '@odgn/ecs/engine';
import {
  armSystems,
  closeStore,
  component,
  components as componentsOf,
  createEntity,
  define,
  defineCollection,
  deleteEntity,
  entities as entitiesOf,
  exists,
  forkWorld,
  get,
  hostCollections,
  hostGet,
  hostPut,
  hostScan,
  memoryBackend,
  put,
  restoreWorld,
  snapshotWorld,
  takeChanges,
  worldId,
  type Eid,
  type Store,
  type StoreError,
  type System
} from '@odgn/ecs/store';
import { createWorld } from '@odgn/ecs/world';

import BELL from '../../spec/ecs-baseline/inputs/bell.talk' with { type: 'text' };
import COMPONENTS from '../../spec/ecs-baseline/inputs/components.json';
import MAIN_V2 from '../../spec/ecs-baseline/inputs/main-v2.edl' with { type: 'text' };
import MAIN from '../../spec/ecs-baseline/inputs/main.edl' with { type: 'text' };
import ROOMS from '../../spec/ecs-baseline/inputs/rooms.edl' with { type: 'text' };

export const STAGES = ['write', 'migrate', 'play', 'read', 'transfer'] as const;
export type Stage = (typeof STAGES)[number];

export type Target = {
  /** Deletes the target SQLite file so `transfer` can restore into a fresh file */
  clearTarget?: () => Promise<void>;
  opfs?: boolean;
  /**
   * Declares every Reference optional, as the pre-extraction TypeScript
   * did, to open a World it wrote: both libraries refuse to make a stored
   * column required (ODGN_INTERCHANGE_OPTIONAL_REFERENCES=1 elsewhere)
   */
  optionalReferences?: boolean;
  path: string;
  type: DatabaseType;
};

/** Where the EDL says it is, so includes resolve without a file system */
const EDL_PATH = '/baseline/main.edl';
const FILES: Record<string, string> = { '/baseline/rooms.edl': ROOMS };
const readFile = (file: string) => {
  const text = FILES[file];
  if (text === undefined) {
    throw new Error(`No baseline input ${file}`);
  }
  return text;
};

type ColumnSpec = {
  default?: unknown;
  index?: boolean;
  name: string;
  on_delete?: 'cascade' | 'nullify' | 'restrict';
  optional?: boolean;
  type: string;
};
type ComponentSpec = {
  columns: ColumnSpec[];
  name: string;
  play_state?: boolean;
};

// components.json in the corpus's column format; a column is optional
// unless it says otherwise, as in odgn_ecs
const column = (c: ColumnSpec, optionalReferences: boolean) => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let b: any;
  switch (c.type) {
    case 'string':
      b = s.string();
      break;
    case 'int':
      b = s.int();
      break;
    case 'float':
      b = s.float();
      break;
    case 'boolean':
      b = s.boolean();
      break;
    case 'json':
      b = s.json();
      break;
    case 'array':
      b = s.array('string');
      break;
    case 'eid':
      b = s.entityId();
      break;
    default:
      throw new Error(`No mapping for column type ${c.type}`);
  }
  // s.entityId() starts optional, so a required Reference says so
  const optional =
    c.optional !== false || (c.type === 'eid' && optionalReferences);
  b = optional ? b.optional() : b.required();
  if (c.default !== undefined) {
    b = b.default(c.default);
  }
  if (c.index) {
    b = b.indexed();
  }
  if (c.on_delete) {
    b = b.onDelete(c.on_delete);
  }
  return b;
};

const components = (optionalReferences: boolean) =>
  (COMPONENTS as ComponentSpec[]).map(c =>
    defineComponent({
      id: c.name,
      ...(c.play_state ? { playState: true } : {}),
      schema: Object.fromEntries(
        c.columns.map(col => [col.name, column(col, optionalReferences)])
      )
    })
  );

const open = async (target: Target) => {
  const db = await createDatabase({
    path: target.path,
    type: target.type,
    ...(target.opfs ? { opfs: true } : {})
  });
  return createWorld(
    [location, ...components(target.optionalReferences === true)],
    {
      backend: sqliteBackend(db)
    }
  );
};

type World = Awaited<ReturnType<typeof open>>;

/** Takes 1 hp from each entity with stats */
const decay: System<Pick<Step, 'store'>> = {
  every: 1000,
  name: 'decay',
  query: { with: ['stats'] },
  run: (eids, step) => {
    for (const eid of eids as number[]) {
      const stats = get(step.store, eid, 'stats')!;
      put(step.store, eid, 'stats', { ...stats, hp: Number(stats.hp) - 1 });
    }
  }
};

/**
 * A table of the Host's own, beside the libraries' tables: what Scripts
 * `show`, written in the World's transaction as an outbox would be. Neither
 * library may change or drop it.
 */
export const HOST_TABLE =
  'CREATE TABLE IF NOT EXISTS host_outbox (id INTEGER PRIMARY KEY, actor INTEGER, text TEXT NOT NULL)';

const named = (world: World, name: string): Eid => {
  const eid = world.getDefinitionNames().get(name);
  if (eid === undefined) {
    throw new Error(`No entity named ${name}`);
  }
  return eid;
};

const sortedNames = (world: World) =>
  Object.fromEntries(
    [...world.getDefinitionNames()].sort(([a], [b]) => (a < b ? -1 : 1))
  );

const stepSummary = (r: StepResult) =>
  r.ok
    ? { changes: r.output.changes, ok: true, world_time: r.output.world_time }
    : { error: String(r.error), ok: false };

/** The adapter and engine as the Host starts them, from the stored World time */
const start = (world: World, worldTime?: number) => {
  const store: Store = world.store;
  const db = sqliteDb(store);
  ensureTables(store);
  db.exec(HOST_TABLE);
  const talk = createEcsTalk(world, {
    capabilities: [timerCapability(store)],
    onShow: (eid, text) =>
      db.exec('INSERT INTO host_outbox (actor, text) VALUES (?1, ?2)', [
        eid,
        text
      ])
  });
  // NorthTalk 0.15.0 (ADR 0185) spells `clock.now` with `for`; keep the baseline file untouched.
  talk.loadAtomScript(
    'bell',
    BELL.replace('ask clock to now', 'ask clock for now')
  );
  const steps: StepResult[] = [];
  const engine = createEngine(store, talk, {
    onStep: r => steps.push(r),
    systems: [decay],
    ...(worldTime === undefined ? {} : { worldTime })
  });
  return { engine, steps, store, talk };
};

/** What a reopened World shows before anything is done to it */
const onOpen = (store: Store) => ({
  // change tracking starts fresh: nothing from before the file was closed
  changes: takeChanges(store),
  // inputs left waiting when it closed, which the Host reports abandoned
  waiting: takeWaiting(store).map(w => ({
    actor: w.actor ?? null,
    input: w.input
  })),
  world_time: storedWorldTime(store)
});

const timers = (store: Store) =>
  timersOf(store, 'bell').map(t => ({
    // encoded Values, as both libraries store them
    args: t.args,
    at: t.at,
    message: t.message,
    name: t.name,
    owner: t.owner
  }));

/**
 * write: builds main.edl, plays it, runs a System, sets a timer with
 * arguments and leaves a Request waiting, then closes. The baseline's
 * scenario, with the Host's table added.
 */
const write = async (target: Target) => {
  const world = await open(target);
  world.executeEDL(MAIN, { path: EDL_PATH, readFile });
  world.flush();
  const store: Store = world.store;
  const id = (name: string) => named(world, name);
  // the Definition names as built, before play deletes the sign
  const names = sortedNames(world);

  // Edits made during play, outside any Step: the gate is opened, Pat
  // arrives holding the sign, the guard is hurt, and the sign is destroyed,
  // which empties Pat's hands (`nullify`)
  put(store, id('gate'), 'door', { is_open: true });
  const pat = createEntity(store);
  put(store, pat, 'described', { name: 'Pat' });
  put(store, pat, 'location', { in: id('hall') });
  put(store, pat, 'holder', { item: id('sign') });
  put(store, id('guard'), 'stats', { hp: 17, speed: 2.25 });
  deleteEntity(store, id('sign'));

  armSystems(store, [decay], 0);
  const { engine, steps } = start(world, 0);

  // a durable timer with arguments, due at 6500 ms
  await engine.step(
    [{ args: [toValue(5), toValue('loud')], message: 'arm', to: id('tower') }],
    { at: 1500 }
  );
  // the System falls due at 1000 and runs once, at 2500
  await engine.advance(2500);
  // a Request whose Run waits 2 s, left waiting when the World closes
  await engine.step(
    step =>
      step.ask(
        { asks: 'request', message: 'slow', to: id('tower') },
        { actor: id('tower'), input: 'slow' },
        () => undefined
      ),
    { at: 3000 }
  );

  await world.close();
  return { names, pat, steps: steps.map(stepSummary) };
};

/** migrate: reopens the World and migrates it to main-v2.edl */
const migrate = async (target: Target) => {
  const world = await open(target);
  const plan = migrateEDL(world, MAIN_V2, { path: EDL_PATH, readFile });
  world.flush();
  await world.close();
  return plan;
};

/**
 * play: reopens the migrated World in the other language, edits it, and
 * runs the engine on from its stored World time until the timer fires
 */
const play = async (target: Target) => {
  const world = await open(target);
  const store: Store = world.store;
  const opened = onOpen(store);
  const id = (name: string) => named(world, name);

  // a default fills the property a write leaves out
  put(store, id('key'), 'stats', { hp: 4 });
  const keyStats = get(store, id('key'), 'stats');
  // a Reference to an entity the new text added
  put(store, id('garden'), 'holder', { item: id('key') });
  // boundary safe integers in an `int` property and nested in `json` (ADR 0014)
  define(
    store,
    component('bounds', [
      { name: 'max', type: 'int' },
      { name: 'min', type: 'int' }
    ])
  );
  put(store, id('garden'), 'bounds', {
    max: 9_007_199_254_740_991,
    min: -9_007_199_254_740_991
  });
  put(store, id('garden'), 'meta', {
    props: { max: 9_007_199_254_740_991, min: -9_007_199_254_740_991 }
  });
  const gardenBounds = get(store, id('garden'), 'bounds');
  const gardenMeta = get(store, id('garden'), 'meta');
  // an entity made in this language, after the ones the other made;
  // omitted properties (`described.note`, `meta.props`) must read back as null
  const quinn = world.create({
    described: { name: 'Quinn' },
    location: { in: id('garden') },
    meta: {}
  }).id;
  world.flush();
  const quinnDescribed = get(store, quinn, 'described');
  const quinnMeta = get(store, quinn, 'meta');
  // deleting the guard takes the shadow tethered to it (`cascade`)
  const guard = id('guard');
  const shadow = id('shadow');
  deleteEntity(store, guard);

  // transactional Host collections survive reopen and cross-language interchange
  defineCollection(store, 'host_notes', 'string');
  hostPut(store, 'host_notes', 'b', null);
  hostPut(store, 'host_notes', 'a', { tag: 'first' });
  hostPut(store, 'host_notes', '\uE000', 'pua');
  hostPut(store, 'host_notes', '😀', 'emoji');
  defineCollection(store, 'host_seq', 'int');
  hostPut(store, 'host_seq', 10, 'ten');
  hostPut(store, 'host_seq', -2, 'neg');
  hostPut(store, 'host_seq', 2, 'two');

  // at 6500 the timer fires with its arguments, and the System catches up
  const { engine, steps } = start(world);
  await engine.advance(6500);
  // a keyed Step beyond 2^32 ms whose World time and receipt survive reopen across languages
  await engine.step(() => 'committed', {
    at: 5_000_000_000,
    idempotencyKey: 'interchange-step-1',
    receiptResult: { ok: true, stage: 'play' }
  });

  const report = {
    after: {
      garden_bounds: gardenBounds,
      garden_meta: gardenMeta,
      guard: exists(store, guard),
      key_stats: keyStats,
      quinn,
      quinn_described: quinnDescribed,
      quinn_meta: quinnMeta,
      shadow: exists(store, shadow),
      timers: timers(store)
    },
    opened,
    steps: steps.map(stepSummary)
  };
  await world.close();
  return report;
};

/**
 * read: the first language reopens the World the other one played, reads
 * it back through its own API, and runs one more Step
 */
const read = async (target: Target) => {
  const world = await open(target);
  const store: Store = world.store;
  const opened = onOpen(store);
  const entities = Object.fromEntries(
    (
      sqliteDb(store).query('SELECT eid FROM entities ORDER BY eid') as {
        eid: Eid;
      }[]
    )
      .map(({ eid }) => eid)
      .map(eid => [eid, sortKeys(componentsOf(store, eid))])
  );
  const names = sortedNames(world);
  const { engine, steps } = start(world);
  // retrying the keyed Step from `play` deduplicates without re-running or emitting onStep
  const retried = await engine.step(
    () => {
      throw new Error('interchange retry must not execute');
    },
    { idempotencyKey: 'interchange-step-1' }
  );
  // the System was last run at 6500, so it runs once at 5_000_001_000
  await engine.advance(5_000_001_000);
  const report = {
    entities,
    host: {
      collections: sortKeys(Object.fromEntries(hostCollections(store))),
      missing: hostGet(store, 'host_notes', 'missing') === undefined,
      notes: hostScan(store, 'host_notes'),
      null_value: hostGet(store, 'host_notes', 'b'),
      seq: hostScan(store, 'host_seq')
    },
    names,
    opened,
    receipts: {
      deduplicated: retried.ok && retried.deduplicated === true,
      list: listReceipts(store).map(r => ({
        has_result: r.hasResult,
        key: r.key,
        ...(r.hasResult ? { result: r.result } : {}),
        world_time: r.worldTime
      }))
    },
    steps: steps.map(stepSummary),
    timers: timers(store)
  };
  await world.close();
  return report;
};

const sortKeys = (o: Record<string, unknown>) =>
  Object.fromEntries(
    Object.entries(o).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  );

/**
 * transfer: verifies unmapped custom SQL table fails with `lossy_transfer`
 * without damaging the source; maps `host_outbox` into a Host collection,
 * restores into memory, advances in memory, forks with Host transform, and
 * exports back to a fresh SQLite file at `target.path`.
 */
const transfer = async (target: Target) => {
  const world = await open(target);
  const store = world.store;
  const sourceId = worldId(store);
  const sourceEntities = entitiesOf(store);

  const outboxBefore = sqliteDb(store).query(
    'SELECT id, actor, text FROM host_outbox ORDER BY id'
  ) as { actor: number; id: number; text: string }[];

  // 1. Unmapped custom SQL table (`host_outbox`) must fail with lossy_transfer
  let unmappedCode: string | undefined;
  try {
    snapshotWorld(store);
  } catch (error) {
    unmappedCode = (error as StoreError).code;
  }
  const outboxAfter = sqliteDb(store).query(
    'SELECT id, actor, text FROM host_outbox ORDER BY id'
  ) as { actor: number; id: number; text: string }[];

  // 2. Explicit mapping + Restore into memory
  const snap = snapshotWorld(store, {
    customTables: {
      host_outbox: {
        collection: 'mapped_outbox',
        key: row => Number(row.id),
        keyType: 'int',
        value: row => ({ actor: Number(row.actor), text: String(row.text) })
      }
    }
  });
  await world.close();

  const restored = restoreWorld(snap, memoryBackend(), {
    writerGeneration: 2
  });
  const mem = restored.store;

  // 3. Advance in memory and confirm saved receipt deduplicates
  const eng = createEngine(mem);
  const dedup = await eng.step(
    () => {
      throw new Error('transfer retry must not execute');
    },
    { idempotencyKey: 'interchange-step-1' }
  );
  const advanced = await eng.step(
    step => {
      hostPut(step.store, 'host_notes', 'mem_roundtrip', true);
    },
    {
      at: 5_000_002_000,
      idempotencyKey: 'transfer-mem-step',
      receiptResult: 'mem-ok'
    }
  );
  const memSnap = snapshotWorld(mem);

  // 4. Fork from memory, clearing mapped_outbox
  const forked = forkWorld(memSnap, memoryBackend(), {
    transformHostCollections: { mapped_outbox: 'clear' }
  });
  const forkReport = {
    entities_match:
      JSON.stringify(entitiesOf(forked)) === JSON.stringify(sourceEntities),
    new_world_id: worldId(forked) !== sourceId,
    outbox_count: hostScan(forked, 'mapped_outbox').length,
    receipts_count: listReceipts(forked).length,
    waiting_count: takeWaiting(forked).length
  };
  closeStore(forked);

  // 5. Export memory -> fresh SQLite file at target.path
  if (target.clearTarget) {
    await target.clearTarget();
  }
  const freshDb = await createDatabase({
    clearExisting: true,
    path: target.path,
    type: target.type,
    ...(target.opfs ? { opfs: true } : {})
  });
  const exported = restoreWorld(memSnap, sqliteBackend(freshDb), {
    writerGeneration: 3
  });
  const exportedReport = {
    advanced_ok: advanced.ok,
    deduplicated_in_memory: dedup.ok && dedup.deduplicated === true,
    fork: forkReport,
    mapped_outbox: hostScan(exported.store, 'mapped_outbox'),
    mem_roundtrip_value: hostGet(exported.store, 'host_notes', 'mem_roundtrip'),
    outbox_intact:
      outboxBefore.length > 0 &&
      JSON.stringify(outboxAfter) === JSON.stringify(outboxBefore),
    same_world_id:
      worldId(mem) === sourceId && worldId(exported.store) === sourceId,
    unmapped_error: unmappedCode,
    world_id: worldId(exported.store),
    world_time: storedWorldTime(exported.store)
  };
  closeStore(mem);
  closeStore(exported.store);
  return exportedReport;
};

export const runStage = (stage: Stage, target: Target): Promise<unknown> => {
  switch (stage) {
    case 'write':
      return write(target);
    case 'migrate':
      return migrate(target);
    case 'play':
      return play(target);
    case 'read':
      return read(target);
    case 'transfer':
      return transfer(target);
  }
};
