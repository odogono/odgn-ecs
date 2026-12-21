import { scriptPath } from '../edl/compile';
import { freeze, type EDLComposition } from '../edl/compose';
import { buildEvidence } from '../edl/execute';
import { cdefFromEDL } from '../edl/helpers';
import { edlRecord } from '../edl/record';
import { walk } from '../edl/references';
import {
  begin,
  commit,
  createEntity,
  entityGeneration,
  put,
  remove,
  rollback,
  select,
  worldId,
  type Component,
  type Store
} from '../store';
import type { Components } from '../types';
import { defineComponentDefs, type World } from '../world';
import type {
  ReloadEntity,
  ReloadOptions,
  ReloadPlan,
  ReloadSession,
  Reservation,
  ScriptBatch
} from './index';
import { equal } from './reconcile';

export type ReloadReport = {
  readonly affectedScripts: readonly string[];
  readonly entities: readonly ReloadEntity[];
  readonly hash: string;
  readonly ids: Readonly<Record<string, number>>;
  readonly noop: boolean;
};

export type ApplyResult<T extends Components> =
  | { report: ReloadReport; session: ReloadSession<T>; status: 'applied' }
  | { status: 'busy' | 'stale' }
  | { error: unknown; status: 'failed' | 'recovery_required' };

// Authority and consumption live outside the inspectable plan. Weak keys let
// the Host drop any number of unapproved previews without retaining them.
type State = {
  composition: EDLComposition;
  sources: ReloadPlan['scriptSources'];
  store: Store;
  version: number;
};
const versions = new WeakMap<Store, number>();
const sessions = new WeakMap<object, State>();
const plans = new WeakMap<
  ReloadPlan,
  {
    batch?: ScriptBatch;
    snapshot: string;
    state: State;
    targets: Set<number>;
    version: number;
  }
>();
const version = (store: Store) => versions.get(store) ?? 0;

export const openSession = <T extends Components>(
  world: World<T>,
  options: ReloadOptions
): ReloadSession<T> => {
  const store = world.store;
  const state = {
    composition: options.composition,
    sources: Object.freeze({ ...options.scriptSources }),
    store,
    version: version(store)
  };
  const session = Object.freeze({
    ...options,
    buildComposition:
      options.buildComposition ??
      (buildEvidence(store)?.hash === options.composition.hash
        ? options.composition
        : undefined),
    get composition() {
      return state.composition;
    },
    id: Symbol('reload'),
    get scriptSources() {
      return state.sources;
    },
    world
  });
  sessions.set(session, state);
  return session;
};

const revision = (adapter: unknown) => {
  if (adapter == null) {
    return null;
  }
  if (typeof adapter === 'object' && 'reloadRevision' in adapter) {
    const value = adapter.reloadRevision;
    if (typeof value === 'number' && Number.isSafeInteger(value)) {
      return value;
    }
  }
  return 'unsupported';
};

export const sessionIssue = <T extends Components>(
  session: ReloadSession<T>
) => {
  const state = sessions.get(session);
  const { store } = session.world;
  if (
    state?.store !== store ||
    state.version !== version(store) ||
    store.transactions.closed ||
    store.transactions.recoveryRequired
  ) {
    return 'unavailable';
  }
  if (revision(session.adapter) === 'unsupported') {
    return 'unsupported_adapter';
  }
  return undefined;
};

export const busy = <T extends Components>(world: World<T>) =>
  world.store.transactions.busy ||
  !!world.activeChanges ||
  world.openChangeScopes > 0 ||
  world.dirtyEntities.size > 0 ||
  world.entitiesToDelete.size > 0;

// An unrelated play-only Entity may appear or disappear. Include retained
// rows only for numeric Reference targets or occupied unique values.
const snapshot = <T extends Components>(
  { adapter, world }: ReloadSession<T>,
  plan: ReloadPlan,
  targets: Set<number>
) => {
  const { store } = world;
  const record = edlRecord(world);
  const projected = new Set(
    plan.entities
      .filter(row => row.components && row.eid !== undefined)
      .map(row => row.eid)
  );
  const definitions = [...store.components.values()];
  const unique = definitions.flatMap(c =>
    c.columns.filter(col => col.unique).map(col => [c.name, col.name] as const)
  );
  const rows = [];
  for (const [id, data] of select(store, [...store.components.keys()])) {
    if (projected.has(id)) {
      rows.push([
        id,
        entityGeneration(store, id),
        data,
        record.getEDLValues(id),
        record.getEntityLineage(id)
      ]);
    } else {
      const values = unique.map(([c, k]) => data[c]?.[k]);
      if (targets.has(id) || values.some(value => value != null)) {
        rows.push([id, entityGeneration(store, id), values]);
      }
    }
  }
  return JSON.stringify({
    atoms: record.atomNames().map(name => [name, record.getAtomLineage(name)]),
    definitions,
    deleted: [...record.getDeletedDefinitionNames()].sort(([a], [b]) =>
      a < b ? -1 : a > b ? 1 : 0
    ),
    hash: record.getEDLHash(),
    id: worldId(store),
    owners: record.getScriptOwners(),
    revision: revision(adapter),
    rows
  });
};

export const remember = <T extends Components>(
  session: ReloadSession<T>,
  plan: ReloadPlan,
  defs: Map<string, Component>,
  batch?: ScriptBatch
) => {
  const state = sessions.get(session)!;
  // Include candidate-only definitions before they have been installed.
  const targets = new Set<number>();
  for (const row of plan.entities) {
    if (!row.components) {
      continue;
    }
    for (const data of [row.components, row.authored]) {
      for (const [name, fields] of Object.entries(data)) {
        for (const col of defs.get(name)!.columns) {
          const id = fields[col.name];
          if (col.type === 'eid' && typeof id === 'number') {
            targets.add(id);
          }
        }
      }
    }
  }
  plans.set(plan, {
    batch,
    snapshot: snapshot(session, plan, targets),
    state,
    targets,
    version: state.version
  });
};

type Write = { data?: Record<string, unknown>; id: number; name: string };

// Prepare detached values before committing. Keep the object held by every
// surviving proxy, and don't touch it at all on a rollback.
const prepareCache = <T extends Components>(
  world: World<T>,
  writes: Write[]
) => {
  const publish: (() => void)[] = [];
  for (const { data, id, name } of writes) {
    const cache = world.entityCache.get(id);
    const entry = cache?.[name];
    if (!cache || !entry) {
      continue;
    }
    if (!data) {
      publish.push(() => {
        delete cache[name];
      });
    } else if (entry.data) {
      const target = entry.data;
      const fields = structuredClone(data);
      for (const col of world.store.components.get(name)!.columns) {
        const value = fields[col.name];
        if (col.type === 'datetime' && typeof value === 'string') {
          fields[col.name] = new Date(value);
        }
      }
      publish.push(() => {
        for (const key of Object.keys(target)) {
          if (!Object.hasOwn(fields, key)) {
            delete (target as Record<string, unknown>)[key];
          }
        }
        Object.assign(target, fields);
      });
    }
  }
  return () => {
    for (const update of publish) {
      update();
    }
  };
};

const stage = <T extends Components>(
  { composition: previous, world }: ReloadSession<T>,
  plan: ReloadPlan
) => {
  const { store } = world;
  const { affectedScripts, composition } = plan;
  const record = edlRecord(world);
  const added = composition.definitions.filter(
    d => !store.components.has(d.id)
  );
  if (added.length) {
    defineComponentDefs(world, added.map(cdefFromEDL));
  }
  const ids = new Map<string, number>();
  for (const row of plan.entities) {
    if (row.components) {
      ids.set(row.name, row.eid ?? createEntity(store));
    }
  }
  const writes: Write[] = [];
  const refresh: Write[] = [];
  const declarations = new Map(composition.entities.map(e => [e.name, e]));
  const rows = plan.entities.map(row => {
    if (!row.components) {
      if (row.action === 'missing' && row.from) {
        record.renameDeletedDefinitionName(row.from, row.name, row.eid!);
      }
      return row;
    }
    const id = ids.get(row.name)!;
    const bound = walk(row, ref => ids.get(ref.path.slice(1))!) as typeof row;
    if (row.action !== 'existing') {
      record.setDefinitionName(row.name, id);
    }
    const bases = declarations.get(row.name)!.extends;
    if (
      row.action === 'created' ||
      !equal(record.getEntityLineage(id), bases)
    ) {
      record.setEntityLineage(id, bases);
    }
    const changed = new Set(row.changes.map(c => c.path[0]!));
    for (const name of changed) {
      const write = { data: bound.components[name], id, name };
      refresh.push(write);
      if (row.changes.some(c => c.action === 'apply' && c.path[0] === name)) {
        writes.push(write);
      }
    }
    if (
      row.action === 'created' ||
      row.changes.some(c => c.action !== 'preserve')
    ) {
      record.setEDLValues(id, bound.authored);
    }
    return { ...bound, eid: id };
  });
  // Free unique keys before inserting either side of a swap. These are
  // Component removals only, so Entity lifetimes and References survive.
  for (const { data, id, name } of writes) {
    if (!data || store.components.get(name)!.columns.some(c => c.unique)) {
      remove(store, id, name);
    }
  }
  for (const { data, id, name } of writes) {
    if (data) {
      put(store, id, name, data);
    }
  }
  if (
    !equal(
      previous.atoms.map(a => [a.name, a.extends]),
      composition.atoms.map(a => [a.name, a.extends])
    )
  ) {
    record.replaceAtoms(
      composition.atoms.map(a => ({
        bases: a.extends,
        name: a.name,
        src: scriptPath(a)
      }))
    );
  }
  if (previous.hash !== composition.hash) {
    record.setEDLHash(composition.hash);
  }
  const report = freeze({
    affectedScripts,
    entities: rows,
    hash: composition.hash,
    ids: Object.fromEntries(ids),
    noop:
      !plan.scriptReview &&
      equal(previous, composition) &&
      rows.every(
        row =>
          !row.components ||
          (row.action === 'existing' &&
            row.changes.every(c => c.action === 'preserve'))
      ) &&
      !added.length
  });
  return { publish: prepareCache(world, refresh), report };
};

const recovery = (store: Store, error: unknown) => {
  store.transactions.recoveryRequired = true;
  return { error, status: 'recovery_required' } as const;
};

/** The Host serialises this synchronous operation with the active Writer. */
export const applyReload = <T extends Components>(
  session: ReloadSession<T>,
  plan: ReloadPlan
): ApplyResult<T> => {
  const { world } = session;
  const { store } = world;
  if (store.transactions.recoveryRequired) {
    return recovery(store, new Error('World requires recovery'));
  }
  if (sessionIssue(session)) {
    return { status: 'stale' };
  }
  if (busy(world)) {
    return { status: 'busy' };
  }
  const saved = plans.get(plan);
  if (
    !saved ||
    saved.state !== sessions.get(session) ||
    saved.version !== saved.state.version
  ) {
    return { status: 'stale' };
  }
  plans.delete(plan);
  let reservation: Reservation | undefined;
  let staged;
  let started = false;
  let refusal: ApplyResult<T> = { status: 'stale' };
  try {
    begin(store);
    started = true;
    if (snapshot(session, plan, saved.targets) === saved.snapshot) {
      reservation = saved.batch?.prepare();
      if (!saved.batch || reservation) {
        staged = stage(session, plan);
      }
    }
  } catch (error) {
    refusal = { error, status: 'failed' };
  }
  if (!staged) {
    try {
      if (store.backend.inTransaction()) {
        rollback(store);
      } else if (started) {
        return recovery(store, new Error('Lost Reload transaction'));
      }
      reservation?.abort();
      if (saved.batch?.uncertain) {
        return recovery(
          store,
          new Error('Unresolved Script reservation', {
            cause: refusal.status === 'failed' ? refusal.error : undefined
          })
        );
      }
      return refusal;
    } catch (error) {
      return recovery(store, error);
    }
  }
  // Once commit has been attempted, a thrown error may mean the
  // acknowledgement was lost. Never try to roll back a published result.
  try {
    commit(store);
    reservation?.publish();
  } catch (error) {
    return recovery(store, error);
  }
  saved.state.composition = plan.composition;
  saved.state.sources = plan.scriptSources;
  versions.set(store, ++saved.state.version);
  try {
    staged.publish();
  } catch (error) {
    // A broken proxy after confirmed commit is an unexpected Host error.
    // Stop gameplay without misreporting the outcome of the transaction.
    store.transactions.recoveryRequired = true;
    throw new Error(
      'Reload committed but proxy refresh failed. Reopen the World.',
      { cause: error }
    );
  }
  return { report: staged.report, session, status: 'applied' };
};
