// The baseline scenario on the TypeScript libraries, shared by the Bun
// generator (bun.ts) and the browser Worker (browser-worker.ts).
// generate/elixir.exs runs the same scenario on the Elixir libraries;
// README.md lists its steps.
import {
  createEngine,
  ensureTables,
  timerCapability,
  type Step
} from '../../../packages/ecs-engine/src/index.ts';
import {
  createEcsTalk,
  location,
  toValue,
  type EcsTalk
} from '../../../packages/ecs-talk/src/index.ts';
import {
  defineComponent,
  s
} from '../../../packages/ecs/src/component/index.ts';
import type { DatabaseType } from '../../../packages/ecs/src/db/index.ts';
import { migrateEDL } from '../../../packages/ecs/src/edl/index.ts';
import {
  armSystems,
  createEntity,
  deleteEntity,
  get,
  put,
  type Store,
  type System
} from '../../../packages/ecs/src/store/index.ts';
import { createWorld } from '../../../packages/ecs/src/world/index.ts';
import BELL from '../inputs/bell.talk' with { type: 'text' };
import COMPONENTS from '../inputs/components.json';
import MAIN_V2 from '../inputs/main-v2.edl' with { type: 'text' };
import MAIN from '../inputs/main.edl' with { type: 'text' };
import ROOMS from '../inputs/rooms.edl' with { type: 'text' };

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

// components.json in the spec's column format; a column is optional unless
// it says otherwise, as in odgn_ecs. Property names stay snake_case, as
// mua-world's do, so both languages name the columns alike
const column = (c: ColumnSpec) => {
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
      throw new Error(`No baseline mapping for column type ${c.type}`);
  }
  if (c.optional !== false) {
    b = b.optional();
  }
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

export const components = () =>
  (COMPONENTS as ComponentSpec[]).map(c =>
    defineComponent({
      id: c.name,
      ...(c.play_state ? { playState: true } : {}),
      schema: Object.fromEntries(c.columns.map(col => [col.name, column(col)]))
    })
  );

export type Target = {
  opfs?: boolean;
  path: string;
  type: DatabaseType;
};

const open = (target: Target) =>
  createWorld([location, ...components()], {
    path: target.path,
    type: target.type,
    ...(target.opfs ? { opfs: true } : {})
  });

/** Takes 1 hp from each entity with stats, as the Elixir generator's does */
const decay: System<Step> = {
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

const named = (names: Map<string, number>, name: string) => {
  const eid = names.get(name);
  if (eid === undefined) {
    throw new Error(`No entity named ${name}`);
  }
  return eid;
};

/** Facts about the run that the World file alone doesn't show */
export type Log = {
  migration?: unknown;
  names: Record<string, number>;
  pat: number;
  steps: unknown[];
};

/**
 * Builds main.edl, plays it, runs a System, sets a timer and leaves a Request
 * waiting, then closes the World.
 */
export const played = async (target: Target): Promise<Log> => {
  const world = await open(target);
  world.executeEDL(MAIN, { path: EDL_PATH, readFile });
  world.flush();
  const store: Store = world.store;
  const names = world.getDefinitionNames();
  const id = (name: string) => named(names, name);

  // Edits made during play, outside any Step: the gate is opened, Pat, an Entity,
  // arrives holding the sign, the guard is hurt, and the sign is destroyed,
  // which empties Pat's hands (`nullify`)
  put(store, id('gate'), 'door', { is_open: true });
  const pat = createEntity(store);
  put(store, pat, 'described', { name: 'Pat' });
  put(store, pat, 'location', { in: id('hall') });
  put(store, pat, 'holder', { item: id('sign') });
  put(store, id('guard'), 'stats', { hp: 17, speed: 2.25 });
  deleteEntity(store, id('sign'));

  ensureTables(store);
  const talk: EcsTalk = createEcsTalk(world, {
    capabilities: [timerCapability(store)]
  });
  talk.loadAtomScript('bell', BELL);
  armSystems(store, [decay], 0);

  const steps: unknown[] = [];
  const engine = createEngine(store, talk, {
    onStep: r => steps.push(r),
    systems: [decay],
    worldTime: 0
  });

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
  return {
    names: Object.fromEntries([...names].sort(([a], [b]) => (a < b ? -1 : 1))),
    pat,
    steps: steps.map(stepSummary)
  };
};

/** Reopens a played World and migrates it to main-v2.edl */
export const migrated = async (target: Target) => {
  const world = await open(target);
  const plan = migrateEDL(world, MAIN_V2, { path: EDL_PATH, readFile });
  world.flush();
  await world.close();
  return plan;
};

const stepSummary = (r: unknown) => {
  const result = r as {
    error?: unknown;
    ok: boolean;
    output?: { changes: unknown; world_time: number };
  };
  return result.ok
    ? {
        changes: result.output!.changes,
        ok: true,
        world_time: result.output!.world_time
      }
    : { error: String(result.error), ok: false };
};
