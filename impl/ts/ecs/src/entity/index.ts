import {
  addComponent,
  applyComponentDefaults,
  makeTrackedComponent,
  removeComponent
} from '../component';
import {
  createEntity as createInStore,
  normaliseQuery,
  select,
  type Condition,
  type Order,
  type QueryOptions as StoreQueryOptions
} from '../store';
import { compareOrderValues, matchesCondition } from '../store/query-eval';
import type {
  Components,
  Entity,
  EntityWithComponents,
  GenericEntity
} from '../types';
import type { World } from '../world';

// Overloads for type inference
type CreateEntityOverloads = {
  <TComponents extends Components, C extends Partial<TComponents>>(
    world: World<TComponents>,
    initialComponents: C
  ): EntityWithComponents<TComponents, keyof C & keyof TComponents>;
  <TComponents extends Components>(
    world: World<TComponents>
  ): EntityWithComponents<TComponents, never>;
};

// Helper type: turn union into intersection
// type UnionToIntersection<U> = (U extends any ? (k: U) => void : never) extends (
//   k: infer I
// ) => void
//   ? I
//   : never;

export const createEntity: CreateEntityOverloads = <
  TComponents extends Components,
  C extends Partial<TComponents>
>(
  world: World<TComponents>,
  initialComponents?: C
): EntityWithComponents<TComponents, keyof C & keyof TComponents> => {
  const prepared: [string, TComponents[string]][] = [];
  if (initialComponents) {
    for (const [c, data] of Object.entries(initialComponents)) {
      if (data !== undefined) {
        prepared.push([
          c,
          applyComponentDefaults(
            world,
            c,
            data as Record<string, unknown>
          ) as TComponents[string]
        ]);
      }
    }
  }

  const eid = createInStore(world.store);
  world.noteChange(eid, true);

  const entity: GenericEntity<TComponents> & Record<string, unknown> = {
    id: eid,
    world
  };
  world.entityCache.set(eid, {});
  for (const [name, dataWithDefaults] of prepared) {
    entity[name] = makeTrackedComponent(entity, name, dataWithDefaults, false);

    if (!world.dirtyEntities.has(eid)) {
      world.dirtyEntities.set(eid, new Set());
    }
    world.dirtyEntities.get(eid)!.add(name);
  }
  // Wrap in a Proxy that intercepts component add/remove via assignment
  const proxied = proxyEntity(world, entity);

  return proxied as EntityWithComponents<
    TComponents,
    keyof C & keyof TComponents
  >;
};

export const isEntity = (val: unknown): val is Entity => {
  if (typeof val !== 'object' || val === null) {
    return false;
  }
  const entity = val as Partial<Entity>;
  return typeof entity.id === 'number';
};

export type QueryOptions<T extends Components> = {
  /**
   * Results are proxies, so assigning a component adds it and assigning
   * null removes it (saved on flush). Pass false for plain objects.
   */
  asProxy?: boolean;
  entity?: GenericEntity<T>;
  limit?: number;
  // Optionally include these components if present on the entity.
  // They are not required to exist and will be omitted if missing.
  maybe?: readonly (keyof T)[];
  offset?: number;
  /** `[component, property, direction?]`; entity id breaks ties */
  orderBy?: readonly Order[];
  /**
   * Conditions that all hold, as the store takes them
   * (`[component, property, op?, value]`)
   */
  where?: readonly Condition[];
  with?: readonly (keyof T)[];
  without?: readonly (keyof T)[];
};

/** The store query for a World query, and the components it reads */
const buildQuery = <T extends Components>(
  world: World<T>,
  options?: QueryOptions<T>
): { names: string[]; opts: StoreQueryOptions } => {
  const withList = (options?.with ?? []) as string[];
  const maybeList = (options?.maybe ?? []) as string[];
  for (const c of [
    ...withList,
    ...maybeList,
    ...((options?.without ?? []) as string[])
  ]) {
    if (!world.defs.has(c)) {
      throw new Error(`Component def not found for ${c}`);
    }
  }
  const names = [...new Set([...withList, ...maybeList])];
  const opts: StoreQueryOptions = {
    with: withList,
    ...(options?.without ? { without: options.without as string[] } : {}),
    ...(options?.where ? { where: options.where } : {}),
    ...(options?.entity ? { eids: [options.entity.id] } : {}),
    ...(options?.orderBy ? { orderBy: options.orderBy } : {}),
    ...(options?.limit !== undefined ? { limit: options.limit } : {}),
    ...(options?.offset !== undefined ? { offset: options.offset } : {})
  };
  return { names, opts };
};

/** A stored value as the entity holds it: a `datetime` is a Date */
const fromStored = (type: string | undefined, value: unknown) =>
  type === 'datetime' && typeof value === 'string' ? new Date(value) : value;

const isDate = (value: unknown): value is Date =>
  Object.prototype.toString.call(value) === '[object Date]';

const getEffectiveComponent = <T extends Components>(
  name: string,
  dirtySet: Set<keyof T>,
  cache:
    Record<string, { data: unknown; exists: boolean } | undefined> | undefined,
  base: Record<string, Record<string, unknown>>
): Record<string, unknown> | undefined => {
  if (dirtySet.has(name as keyof T)) {
    const entry = cache?.[name];
    if (!entry || entry.data === null) {
      return undefined;
    }
    return entry.data as Record<string, unknown>;
  }
  return base[name];
};

const toEvalValue = (value: unknown): unknown =>
  isDate(value) ? value.toISOString() : value;

export const mapRowToEntity = <T extends Components>(
  world: World<T>,
  [eid, components]: [number, Record<string, Record<string, unknown>>]
) => {
  const entity = { id: eid, world } as Entity<keyof Components>;
  for (const [name, stored] of Object.entries(components)) {
    const def = world.defs.get(name)!;
    const data: Record<string, unknown> = {};
    for (const col of def.schema.columns) {
      data[col.name] = fromStored(col.type, stored[col.name]);
    }
    (entity as Record<PropertyKey, unknown>)[name] = makeTrackedComponent(
      entity,
      name,
      data,
      true,
      'read'
    );
  }
  return entity;
};

const mapSelectedRow = <T extends Components>(
  world: World<T>,
  eid: number,
  storedComponents: Record<string, Record<string, unknown>>,
  names: readonly string[],
  dirtySet?: Set<keyof T>
) => {
  const entity = { id: eid, world } as Entity<keyof Components>;
  const cache = dirtySet ? world.entityCache.get(eid) : undefined;
  for (const name of names) {
    if (dirtySet?.has(name as keyof T)) {
      const entry = cache?.[name];
      if (entry && entry.data !== null) {
        (entity as Record<PropertyKey, unknown>)[name] = makeTrackedComponent(
          entity,
          name,
          entry.data as Record<string, unknown>,
          false,
          'read'
        );
      }
      continue;
    }
    const stored = storedComponents[name];
    if (stored === undefined) {
      continue;
    }
    const def = world.defs.get(name)!;
    const data: Record<string, unknown> = {};
    for (const col of def.schema.columns) {
      data[col.name] = fromStored(col.type, stored[col.name]);
    }
    (entity as Record<PropertyKey, unknown>)[name] = makeTrackedComponent(
      entity,
      name,
      data,
      true,
      'read'
    );
  }
  return entity;
};

const selectWithoutPendingDeletes = <T extends Components>(
  world: World<T>,
  names: readonly string[],
  opts: StoreQueryOptions,
  selectRows: typeof select
) => {
  const pendingDeletes = world.entitiesToDelete;
  const { limit, offset = 0, ...rest } = opts;
  const storeOpts: StoreQueryOptions =
    limit === undefined
      ? rest
      : { ...rest, limit: offset + limit + pendingDeletes.size };
  const rows = selectRows(world.store, names, storeOpts).filter(
    ([eid]) => !pendingDeletes.has(eid)
  );
  return rows
    .slice(offset, limit === undefined ? undefined : offset + limit)
    .map(row => mapRowToEntity(world, row));
};

const run = <T extends Components>(
  world: World<T>,
  options: QueryOptions<T> | undefined
) => {
  const { names, opts } = buildQuery(world, options);
  return selectWorldEntities(world, names, opts);
};

/** Apply the same pending writes and pagination to World and SQLite queries. */
export const selectWorldEntities = <T extends Components>(
  world: World<T>,
  names: readonly string[],
  opts: StoreQueryOptions,
  selectRows = select
) => {
  const pendingDeletes = world.entitiesToDelete;
  const dirtyEntities = world.dirtyEntities;

  // Clean fast path: no pending writes or deletions anywhere in the World.
  if (dirtyEntities.size === 0 && pendingDeletes.size === 0) {
    return selectRows(world.store, names, opts).map(row =>
      mapRowToEntity(world, row)
    );
  }

  // Delete-only fast path: an entity deleted since the last flush is gone
  // from the World's view, though its rows stay until the flush.
  if (dirtyEntities.size === 0) {
    return selectWithoutPendingDeletes(world, names, opts, selectRows);
  }

  const q = normaliseQuery(world.store, opts);
  if (!q) {
    return [];
  }

  const orderNames = q.orderBy.map(o => o.name);
  const relevant = new Set<string>([
    ...q.with,
    ...q.without,
    ...orderNames,
    ...names
  ]);

  const eidFilter = q.eids ? new Set(q.eids) : undefined;
  const dirtyRelevant = new Set<number>();
  for (const [eid, dirtySet] of dirtyEntities) {
    if (pendingDeletes.has(eid)) {
      continue;
    }
    if (eidFilter && !eidFilter.has(eid)) {
      continue;
    }
    for (const comp of dirtySet) {
      if (relevant.has(comp as string)) {
        dirtyRelevant.add(eid);
        break;
      }
    }
  }

  // No dirty entity touches any component relevant to this query.
  if (dirtyRelevant.size === 0) {
    if (pendingDeletes.size === 0) {
      return selectRows(world.store, names, opts).map(row =>
        mapRowToEntity(world, row)
      );
    }
    return selectWithoutPendingDeletes(world, names, opts, selectRows);
  }

  const { limit, offset = 0, ...unpaged } = opts;
  if (limit === 0) {
    return [];
  }

  // Fetch clean matching rows (including orderBy components for sorting),
  // skipping entities that are deleted or have dirty relevant components.
  // Because the store returns rows already sorted by `(orderBy, eid)`, at most
  // `offset + limit` clean rows can appear in the final page, and at most
  // `pendingDeletes.size + dirtyRelevant.size` store rows can be skipped.
  const storeSelectNames = [...new Set([...names, ...orderNames])];
  const baseOpts: StoreQueryOptions =
    limit === undefined
      ? unpaged
      : {
          ...unpaged,
          limit: offset + limit + pendingDeletes.size + dirtyRelevant.size
        };
  const candidates: Array<{
    dirtySet?: Set<keyof T>;
    eid: number;
    stored: Record<string, Record<string, unknown>>;
  }> = [];

  for (const [eid, stored] of selectRows(
    world.store,
    storeSelectNames,
    baseOpts
  )) {
    if (pendingDeletes.has(eid) || dirtyRelevant.has(eid)) {
      continue;
    }
    candidates.push({ eid, stored });
  }

  // Batch-read stored components for dirty relevant entities so we can overlay
  // their pending component state and evaluate membership, predicates, and order.
  const dirtyList = [...dirtyRelevant];
  const storedByEid = new Map<number, Record<string, Record<string, unknown>>>(
    selectRows(world.store, [...relevant], { eids: dirtyList })
  );

  for (const eid of dirtyList) {
    const base = storedByEid.get(eid);
    if (!base) {
      continue;
    }
    const dirtySet = dirtyEntities.get(eid)!;
    const cache = world.entityCache.get(eid);

    let matched = true;
    for (const name of q.with) {
      if (getEffectiveComponent(name, dirtySet, cache, base) === undefined) {
        matched = false;
        break;
      }
    }
    if (!matched) {
      continue;
    }
    for (const name of q.without) {
      if (getEffectiveComponent(name, dirtySet, cache, base) !== undefined) {
        matched = false;
        break;
      }
    }
    if (!matched) {
      continue;
    }
    for (const cond of q.where) {
      const data = getEffectiveComponent(cond.name, dirtySet, cache, base);
      if (data === undefined) {
        matched = false;
        break;
      }
      const raw = dirtySet.has(cond.name as keyof T)
        ? toEvalValue(data[cond.prop])
        : data[cond.prop];
      if (!matchesCondition(cond, raw)) {
        matched = false;
        break;
      }
    }
    if (!matched) {
      continue;
    }

    candidates.push({ dirtySet, eid, stored: base });
  }

  const orderCols = q.orderBy.map(order => {
    const comp = world.store.components.get(order.name)!;
    const col = comp.columns.find(c => c.name === order.prop)!;
    return { col, order };
  });

  const orderValue = (
    row: (typeof candidates)[number],
    name: string,
    prop: string
  ): unknown => {
    const data = row.dirtySet
      ? getEffectiveComponent(
          name,
          row.dirtySet,
          world.entityCache.get(row.eid),
          row.stored
        )
      : row.stored[name];
    const raw = data?.[prop];
    return row.dirtySet?.has(name as keyof T) ? toEvalValue(raw) : raw;
  };

  candidates.sort((a, b) => {
    for (const { col, order } of orderCols) {
      const cmp = compareOrderValues(
        col,
        order.dir,
        orderValue(a, order.name, order.prop),
        orderValue(b, order.name, order.prop)
      );
      if (cmp !== 0) {
        return cmp;
      }
    }
    return a.eid - b.eid;
  });

  const page = candidates.slice(
    offset,
    limit === undefined ? undefined : offset + limit
  );

  return page.map(row =>
    mapSelectedRow(world, row.eid, row.stored, names, row.dirtySet)
  );
};

/**
 * Create a Proxy wrapper around an entity object that intercepts
 * component add/remove via property assignment.
 */
const proxyEntity = <T extends Components>(
  world: World<T>,
  entity: GenericEntity<T>
) =>
  new Proxy(entity as GenericEntity<T> & Record<PropertyKey, unknown>, {
    set(target, prop, value) {
      const propName = String(prop);

      // Add/replace component by assignment of an object
      if (
        propName !== 'id' &&
        propName !== 'world' &&
        typeof value === 'object' &&
        value !== null
      ) {
        if (world.defs.has(propName)) {
          addComponent(target, propName, value as T[keyof T]);
          return true;
        }
      }

      // Remove component by assigning null/undefined
      if (
        propName !== 'id' &&
        propName !== 'world' &&
        (value === null || value === undefined)
      ) {
        if (world.defs.has(propName)) {
          removeComponent(target, propName);
          return true;
        }
      }

      // Fallback to normal set
      target[prop] = value;
      return true;
    }
  });

/**
 * Wrap a queried entity in a Proxy to intercept component add/remove via
 * property assignment, matching the ergonomics of createEntity.
 */
export const asProxiedEntity = <T extends Components>(
  entity: GenericEntity<T>
) => {
  const { world } = entity;
  return proxyEntity(world, entity) as GenericEntity<T>;
};

/**
 * Query a single entity
 * @param world
 * @param options
 * @returns
 */
// Overloads to narrow result based on `with` keys
export function queryEntity<
  T extends Components,
  W extends readonly (keyof T)[]
>(
  world: World<T>,
  options: QueryOptions<T> & { with: W }
): EntityWithComponents<T, W[number]> | null;
export function queryEntity<T extends Components>(
  world: World<T>,
  options?: QueryOptions<T>
): EntityWithComponents<T, never> | null;
export function queryEntity<T extends Components>(
  world: World<T>,
  options?: QueryOptions<T>
) {
  let result = run(world, { ...options, limit: 1 })[0] ?? null;
  if (result && (options?.asProxy ?? true)) {
    result = asProxiedEntity(result as GenericEntity<T>) as typeof result;
  }
  return result;
}

export function queryEntities<
  T extends Components,
  W extends readonly (keyof T)[]
>(
  world: World<T>,
  options: QueryOptions<T> & { with: W }
): Array<EntityWithComponents<T, W[number]>>;
export function queryEntities<T extends Components>(
  world: World<T>,
  options?: QueryOptions<T>
): Array<EntityWithComponents<T, never>>;
export function queryEntities<T extends Components>(
  world: World<T>,
  options?: QueryOptions<T>
) {
  const asProxy = options?.asProxy ?? true;
  const entities = run(world, options);

  if (asProxy) {
    return entities.map(e => asProxiedEntity(e as GenericEntity<T>));
  }

  return entities;
}

export function queryEntitiesIterator<
  T extends Components,
  W extends readonly (keyof T)[]
>(
  world: World<T>,
  options: QueryOptions<T> & { with: W }
): {
  [Symbol.iterator](): IterableIterator<EntityWithComponents<T, W[number]>>;
} & {
  [Symbol.dispose](): void;
};
export function queryEntitiesIterator<T extends Components>(
  world: World<T>,
  options?: QueryOptions<T>
): { [Symbol.iterator](): IterableIterator<EntityWithComponents<T, never>> } & {
  [Symbol.dispose](): void;
};
export function queryEntitiesIterator<T extends Components>(
  world: World<T>,
  options?: QueryOptions<T>
) {
  const asProxy = options?.asProxy ?? true;
  const entities = run(world, options);
  return {
    [Symbol.dispose]: () => {},
    *[Symbol.iterator]() {
      for (const entity of entities) {
        yield asProxy ? asProxiedEntity(entity as GenericEntity<T>) : entity;
      }
    }
  };
}
