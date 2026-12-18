import {
  query,
  select,
  type Data,
  type Eid,
  type QueryOptions,
  type Store
} from './index';

/**
 * A System: logic that runs at its own interval over every entity matching
 * its query (Hero World ADRs 0018 and 0020), as `OdgnEcs.System`.
 *
 * The store keeps no clock and runs nothing by itself. The caller says what
 * the time is, in a unit of its choosing (mua uses World time in
 * milliseconds), asks which Systems are `due`, and runs each with
 * `runSystem`, inside whatever transaction it commits by, such as a Step.
 * When each System last ran is World data, kept by the backend, so a restarted
 * World carries on where it stopped.
 *
 * A System first seen at time `t` runs one interval later, not at once. One
 * that has missed several intervals, as after a long Step, runs once.
 */
export type System<C = unknown, R = unknown> = {
  /** The interval, in the caller's time unit */
  every: number;
  /** Unique among the World's Systems */
  name: string;
  /** Chooses the entities, as `query` does */
  query?: QueryOptions;
  /** Gets the entities, or with `select` each with its data, and `context` */
  run: (entities: Eid[] | [Eid, Record<string, Data>][], context: C) => R;
  /** Component names to read with each entity, as `select` does */
  select?: readonly string[];
};

const lastRuns = (store: Store) => store.backend.systemRuns();

const record = (store: Store, name: string, at: number) =>
  store.backend.recordSystemRun(name, at);

/**
 * Records each System the World hasn't seen before as having run at `now`,
 * so it first runs one interval later. A host calls it when the World
 * starts; `due` does it too, for a System added later.
 */
export const armSystems = (
  store: Store,
  systems: readonly Pick<System, 'name'>[],
  now: number
) => {
  const last = lastRuns(store);
  for (const { name } of systems) {
    if (!last.has(name)) {
      record(store, name, now);
    }
  }
};

/** The Systems due at `now`, in the order given */
export const dueSystems = <S extends Pick<System, 'every' | 'name'>>(
  store: Store,
  systems: readonly S[],
  now: number
): S[] => {
  armSystems(store, systems, now);
  const last = lastRuns(store);
  return systems.filter(s => now >= last.get(s.name)! + s.every);
};

/**
 * When the first of `systems` is next due, or undefined for none. A System
 * the World hasn't seen yet isn't counted: it is armed when `dueSystems`
 * first sees it.
 */
export const nextDue = (
  store: Store,
  systems: readonly Pick<System, 'every' | 'name'>[]
): number | undefined => {
  const last = lastRuns(store);
  const times = systems
    .filter(s => last.has(s.name))
    .map(s => last.get(s.name)! + s.every);
  return times.length === 0 ? undefined : Math.min(...times);
};

const prepareSystem = <C, R>(
  store: Store,
  system: System<C, R>,
  now: number,
  source: 'engine' | 'caller'
) => {
  const options = system.query ?? {};
  const entities = system.select
    ? select(store, system.select, options)
    : query(store, options);
  const name = system.name;
  record(store, name, now);
  const end = store.transactions.startSystem(name, source, now, entities);
  return { end, entities };
};

/**
 * Runs a System over its entities with `context`, and records that it ran
 * at `now`. Returns what its `run` function returns.
 */
export const runSystem = <C, R>(
  store: Store,
  system: System<C, R>,
  now: number,
  context: C
): R => {
  const { end, entities } = prepareSystem(store, system, now, 'caller');
  return store.transactions.duringExecution(() => {
    try {
      const result = system.run(entities, context);
      end?.('returned', result);
      return result;
    } catch (error) {
      end?.('threw');
      throw error;
    }
  });
};

/** @internal The engine already awaits the input of a scheduled Step. */
export const runScheduledSystem = async <C>(
  store: Store,
  system: System<C>,
  now: number,
  context: C
) => {
  const { end, entities } = prepareSystem(store, system, now, 'engine');
  let returned = false;
  try {
    const result = store.transactions.duringExecution(() =>
      system.run(entities, context)
    );
    returned = true;
    const value = await result;
    end?.('fulfilled');
    return value;
  } catch (error) {
    end?.(returned ? 'rejected' : 'threw');
    throw error;
  }
};
