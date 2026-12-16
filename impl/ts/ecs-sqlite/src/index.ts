/**
 * Optional SQLite storage backend, Bun/WASM drivers, raw SQL queries, World
 * file format inspection, and file helpers for `@odgn/ecs` (ADR 0004).
 */
import {
  asProxiedEntity,
  mapRowToEntity,
  type QueryOptions as WorldQueryOptions
} from '@odgn/ecs/entity';
import {
  normaliseQuery,
  registerSqliteOpener,
  type SqliteOpenOptions
} from '@odgn/ecs/experimental/store';
import {
  StoreError,
  openStore,
  type Component,
  type Condition,
  type Data,
  type Eid,
  type OpenStoreOptions,
  type QueryOptions,
  type Store
} from '@odgn/ecs/store';
import type {
  CDef,
  Components,
  EntityWithComponents,
  GenericEntity,
  InferComponentsFromCDefs
} from '@odgn/ecs/types';
import {
  createWorld,
  type CreateWorldOptions,
  type World
} from '@odgn/ecs/world';

import {
  DatabaseType,
  createAutoDatabase,
  createBunDatabase,
  createDatabase,
  createWasmDatabase,
  isSqliteFile,
  replaceDatabase,
  type CreateDatabaseOptions,
  type Database,
  type Statement,
  type StatementArgs,
  type StatementRunResult
} from './db';
import {
  FORMAT_2_SCHEMA,
  formatMarker,
  markFormat,
  refuseNewer,
  storageFormat
} from './format';
import {
  SCHEMA,
  isSqlite,
  sqliteBackend,
  type RawSql,
  type SqliteBackend
} from './sqlite';
import { ident, tableName } from './sqlite/sql';

export {
  createAutoDatabase,
  createBunDatabase,
  createDatabase,
  createWasmDatabase,
  DatabaseType,
  FORMAT_2_SCHEMA,
  formatMarker,
  ident,
  isSqlite,
  isSqliteFile,
  markFormat,
  refuseNewer,
  replaceDatabase,
  SCHEMA,
  sqliteBackend,
  storageFormat,
  tableName,
  type CreateDatabaseOptions,
  type Database,
  type RawSql,
  type SqliteBackend,
  type Statement,
  type StatementArgs,
  type StatementRunResult
};

/** Returns the underlying SQLite `Database` of a SQLite-backed Store or World */
export const sqliteDb = (target: Store | { store: Store }): Database => {
  const store = 'backend' in target ? target : target.store;
  if (!isSqlite(store.backend)) {
    throw new TypeError(
      'This World has no SQLite connection. Open it with @odgn/ecs-sqlite to use SQL APIs.'
    );
  }
  return store.backend.db;
};

/** Opens a `@odgn/ecs` Store directly over a SQLite `Database` */
export const openSqliteStore = (
  db: Database,
  options: OpenStoreOptions = {}
): Store => openStore(sqliteBackend(db, options), options);

/** Options for raw SQL queries (`querySql` and `selectSql`) */
export type SqlQueryOptions = QueryOptions & {
  /** Extra SQL condition on a SQLite-backed World (joins `e.eid`) */
  sql?: RawSql;
};

/** Queries entity IDs with an optional raw SQL predicate on a SQLite Store */
export const querySql = (store: Store, opts: SqlQueryOptions = {}): Eid[] => {
  const q = normaliseQuery(store, opts);
  if (!q) {
    return [];
  }
  if (!isSqlite(store.backend)) {
    throw new TypeError(
      'Raw SQL query options require the SQLite backend (@odgn/ecs-sqlite).'
    );
  }
  return store.backend.selectSql(q, [], opts.sql).map(([eid]) => eid);
};

/** Selects entities and components with an optional raw SQL predicate */
export const selectSql = (
  store: Store,
  names: readonly string[],
  opts: SqlQueryOptions = {}
): [Eid, Record<string, Data>][] => {
  const q = normaliseQuery(store, opts);
  if (!q) {
    return [];
  }
  if (!isSqlite(store.backend)) {
    throw new TypeError(
      'Raw SQL query options require the SQLite backend (@odgn/ecs-sqlite).'
    );
  }
  const selected = [...new Set(names)]
    .map(n => store.components.get(n))
    .filter((c): c is Component => c !== undefined);
  return store.backend.selectSql(q, selected, opts.sql);
};

/** Options for World-level raw SQL queries (`queryEntitiesSql` / `queryEntitySql`) */
export type WorldSqlQueryOptions<T extends Components> = Omit<
  WorldQueryOptions<T>,
  'where'
> & {
  args?: unknown[];
  /**
   * Conditions as the store takes them, or a raw SQL condition in which each
   * component is joined under its name, with `args` for its `?` placeholders.
   */
  where?: string | readonly Condition[];
};

const rewriteJsonDotPaths = <T extends Components>(
  world: World<T>,
  where: string
) => {
  const re =
    /\b([A-Z_a-z]\w*)\.([A-Z_a-z]\w*)(?:\.((?:[A-Z_a-z]\w*|\d+)(?:\.(?:[A-Z_a-z]\w*|\d+))*))?/g;
  return where.replaceAll(
    re,
    (full, alias: string, col: string, rest: string | undefined) => {
      const column = world.defs
        .get(alias)
        ?.component.columns.find(c => c.name === col);
      if (!column) {
        return full;
      }
      const ref = `${ident(alias)}.${ident(col)}`;
      if (!rest) {
        return ref;
      }
      return column.type === 'json'
        ? `json_extract(${ref}, '$.${rest}')`
        : full;
    }
  );
};

const runWorldSql = <T extends Components>(
  world: World<T>,
  options: WorldSqlQueryOptions<T> | undefined
) => {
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
  const raw = typeof options?.where === 'string' ? options.where : undefined;
  let names = [...new Set([...withList, ...maybeList])];
  if (raw !== undefined && names.length === 0) {
    names = [...world.defs.keys()];
  }
  const opts: SqlQueryOptions = {
    with: withList,
    ...(options?.without ? { without: options.without as string[] } : {}),
    ...(Array.isArray(options?.where)
      ? { where: options.where as Condition[] }
      : {}),
    ...(raw !== undefined
      ? {
          sql: {
            args: options?.args ?? [],
            where: rewriteJsonDotPaths(world, raw)
          }
        }
      : {}),
    ...(options?.entity ? { eids: [options.entity.id] } : {}),
    ...(options?.orderBy ? { orderBy: options.orderBy } : {}),
    ...(options?.limit !== undefined ? { limit: options.limit } : {}),
    ...(options?.offset !== undefined ? { offset: options.offset } : {})
  };
  const pending = world.entitiesToDelete;
  try {
    if (pending.size === 0) {
      return selectSql(world.store, names, opts).map(row =>
        mapRowToEntity(world, row)
      );
    }
    const { limit, offset = 0, ...rest } = opts;
    const rows = selectSql(world.store, names, rest).filter(
      ([eid]) => !pending.has(eid)
    );
    return rows
      .slice(offset, limit === undefined ? undefined : offset + limit)
      .map(row => mapRowToEntity(world, row));
  } catch (error) {
    if (raw !== undefined) {
      const msg = error instanceof Error ? error.message : String(error);
      throw new StoreError('sqlite', `${msg} (SQL: ${raw})`);
    }
    throw error;
  }
};

/** Queries World entities with an optional raw SQL `where` predicate */
export function queryEntitiesSql<
  T extends Components,
  W extends readonly (keyof T)[]
>(
  world: World<T>,
  options: WorldSqlQueryOptions<T> & { with: W }
): Array<EntityWithComponents<T, W[number]>>;
export function queryEntitiesSql<T extends Components>(
  world: World<T>,
  options?: WorldSqlQueryOptions<T>
): Array<EntityWithComponents<T, never>>;
export function queryEntitiesSql<T extends Components>(
  world: World<T>,
  options?: WorldSqlQueryOptions<T>
) {
  const asProxy = options?.asProxy ?? true;
  const entities = runWorldSql(world, options);
  return asProxy
    ? entities.map(e => asProxiedEntity(e as GenericEntity<T>))
    : entities;
}

/** Queries a single World entity with an optional raw SQL `where` predicate */
export function queryEntitySql<
  T extends Components,
  W extends readonly (keyof T)[]
>(
  world: World<T>,
  options: WorldSqlQueryOptions<T> & { with: W }
): EntityWithComponents<T, W[number]> | null;
export function queryEntitySql<T extends Components>(
  world: World<T>,
  options?: WorldSqlQueryOptions<T>
): EntityWithComponents<T, never> | null;
export function queryEntitySql<T extends Components>(
  world: World<T>,
  options?: WorldSqlQueryOptions<T>
) {
  let result = runWorldSql(world, { ...options, limit: 1 })[0] ?? null;
  if (result && (options?.asProxy ?? true)) {
    result = asProxiedEntity(result as GenericEntity<T>) as typeof result;
  }
  return result;
}

const defaultDriverType = (): DatabaseType => {
  const hasBun = (globalThis as { Bun?: unknown }).Bun !== undefined;
  return hasBun ? DatabaseType.BUN : DatabaseType.WASM;
};

const openSqliteBackendFromOptions = async (options: SqliteOpenOptions) => {
  const type =
    (options.dbType as DatabaseType | undefined) ??
    (options.type as DatabaseType | undefined) ??
    defaultDriverType();
  const db = await createDatabase({
    ...options,
    path: options.path || ':memory:',
    type
  });
  return sqliteBackend(db, {
    ...(options.worldId === undefined ? {} : { worldId: options.worldId })
  });
};

/**
 * Registers the SQLite backend with `@odgn/ecs` so path-based `createWorld`
 * calls (including `:memory:` and browser WASM options) open SQLite Worlds.
 */
export const registerSqliteBackend = (): void => {
  registerSqliteOpener(openSqliteBackendFromOptions);
};

/** Unregisters the SQLite backend from `@odgn/ecs` (mainly for tests). */
export const unregisterSqliteBackend = (): void => {
  registerSqliteOpener(undefined);
};

/** Saves a SQLite-backed World to a file on disk */
export const saveWorld = async <T extends Components>(
  world: World<T>,
  path: string
): Promise<void> => {
  const db = sqliteDb(world);
  const fs = (
    globalThis as { process?: { getBuiltinModule?: (id: string) => unknown } }
  ).process?.getBuiltinModule?.('node:fs') as
    typeof import('node:fs') | undefined;
  if (fs?.existsSync(path)) {
    fs.unlinkSync(path);
  }
  await db.saveToPath(path);
};

/** Loads an existing SQLite World file from disk with component validation */
export const loadWorld = async <TDefs extends readonly CDef[]>(
  componentDefs: TDefs,
  path: string,
  options?: Omit<CreateWorldOptions, 'path'> & CreateDatabaseOptions
): Promise<World<InferComponentsFromCDefs<TDefs>>> => {
  const fs = (
    globalThis as { process?: { getBuiltinModule?: (id: string) => unknown } }
  ).process?.getBuiltinModule?.('node:fs') as
    typeof import('node:fs') | undefined;
  if (fs && !fs.existsSync(path)) {
    throw new StoreError('sqlite', `Database file not found: ${path}`);
  }
  const db = await createDatabase({
    ...options,
    path,
    type: options?.type ?? defaultDriverType()
  });
  return createWorld(componentDefs, {
    ...(options?.allowRedefineDefinitions === undefined
      ? {}
      : { allowRedefineDefinitions: options.allowRedefineDefinitions }),
    ...(options?.edl === undefined ? {} : { edl: options.edl }),
    ...(options?.worldId === undefined ? {} : { worldId: options.worldId }),
    backend: sqliteBackend(db, {
      ...(options?.worldId === undefined ? {} : { worldId: options.worldId })
    })
  });
};
