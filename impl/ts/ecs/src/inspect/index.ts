import { selectWorldEntities } from '../entity';
import {
  components,
  entityGeneration,
  exists,
  query,
  type Component,
  type Data,
  type Eid,
  type QueryOptions,
  type Store
} from '../store';
import type { Components } from '../types';
import type { World } from '../world';

export type Inspection<T> = { status: 'busy' } | { status: 'ok'; value: T };
export type Page = { limit?: number; offset?: number };
export type EntityIdentity = { id: Eid; lifetime: string };
export type InspectedEntity = EntityIdentity & {
  components: Record<string, Data>;
  definitionName: string | null;
  lineage: string[];
  /** Only pending Components. A null previous value means a pending addition. */
  storedBeforePending: Record<string, Data | null>;
};

type Source<T extends Components> = Store | World<T>;

const read = <T extends Components, R>(
  source: Source<T>,
  inspect: (store: Store) => R
): Inspection<R> => {
  const store = 'store' in source ? source.store : source;
  return store.transactions.busy
    ? { status: 'busy' }
    : { status: 'ok', value: inspect(store) };
};

const page = ({ limit = 100, offset = 0 }: Page) => {
  if (
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    !Number.isSafeInteger(limit) ||
    limit < 0 ||
    !Number.isSafeInteger(offset + limit)
  ) {
    throw new TypeError('Invalid inspection offset or limit');
  }
  return { limit, offset };
};

// An open Store can start with existing Entities, all at generation zero.
// Scope tokens to the opening, even when the World ID survives a Restore.
const openings = new WeakMap<Store, string>();
const identity = (store: Store, id: Eid): EntityIdentity => {
  let opening = openings.get(store);
  if (opening === undefined) {
    opening = crypto.randomUUID();
    openings.set(store, opening);
  }
  return { id, lifetime: `${opening}:${id}:${entityGeneration(store, id)}` };
};

/** Detached Component Definitions in ascending name order. */
export const inspectDefinitions = <T extends Components>(
  source: Source<T>,
  options: Page = {}
): Inspection<Component[]> =>
  read(source, store => {
    const { limit, offset } = page(options);
    const names = [...store.components.keys()]
      .sort()
      .slice(offset, offset + limit);
    return structuredClone(names.map(name => store.components.get(name)!));
  });

/** Page through matching identities without loading tracked Components. */
export const inspectEntities = <T extends Components>(
  source: Source<T>,
  options: QueryOptions = {}
): Inspection<EntityIdentity[]> =>
  read(source, store => {
    const opts = { ...options, ...page(options) };
    // Selecting no columns keeps the World's pending membership and ordering
    // rules without refreshing its cache or constructing Component proxies.
    const ids =
      'store' in source
        ? selectWorldEntities(source, [], opts).map(entity => entity.id)
        : query(store, opts);
    return ids.map(id => identity(store, id));
  });

/** Read one Entity, including its live EDL identity. Missing Entities return null. */
export const inspectEntity = <T extends Components>(
  source: Source<T>,
  id: Eid
): Inspection<InspectedEntity | null> =>
  read(source, store => {
    const world = 'store' in source ? source : undefined;
    if (world?.entitiesToDelete.has(id) || !exists(store, id)) {
      return null;
    }
    const values = { ...components(store, id) };
    const storedBeforePending: Record<string, Data | null> = {};
    if (world) {
      const cache = world.entityCache.get(id);
      for (const key of world.dirtyEntities.get(id) ?? []) {
        const name = String(key);
        const entry = cache?.[key];
        if (entry) {
          storedBeforePending[name] = values[name] ?? null;
          if (entry.data === null) {
            delete values[name];
          } else {
            values[name] = entry.data as Data;
          }
        }
      }
    }
    const definition = values.edl_definition?.name;
    return structuredClone({
      ...identity(store, id),
      components: values,
      definitionName: typeof definition === 'string' ? definition : null,
      lineage: store.backend.edl.entityLineage(id),
      storedBeforePending
    });
  });
