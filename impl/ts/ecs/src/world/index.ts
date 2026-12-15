import {
  addComponent,
  applyComponentDefaults,
  makeTrackedComponent,
  removeComponent,
  toTableName
} from '../component';
import type { ComponentInput } from '../component/types';
import {
  DatabaseType,
  createDatabase,
  type CreateDatabaseOptions,
  type Database,
  type LoadFromJSONOptions,
  type SaveToJSONOptions
} from '../db';
import {
  loadFromJSON as sharedLoadFromJSON,
  saveToJSON as sharedSaveToJSON
} from '../db/json-functions';
import { executeEDL, type ExecuteOptions } from '../edl';
import { parseNodes } from '../edl/compile';
import { parseDefsFromEDL } from '../edl/helpers';
import { edlRecord, type ScriptOwner } from '../edl/record';
import {
  queryEntities,
  queryEntitiesIterator,
  queryEntity,
  type QueryOptions
} from '../entity';
import {
  createComponentNotFoundError,
  createDuplicateComponentDefinitionError,
  createEntityNotFoundError,
  createWorldNotInitializedError
} from '../error';
import { createLog } from '../helpers/log';
import {
  closeStore,
  createEntity as createInStore,
  define as defineInStore,
  deleteEntity as deleteInStore,
  exists as existsInStore,
  get as getFromStore,
  inSavepoint as inStoreSavepoint,
  memoryBackend,
  onStoreTransaction,
  openStore,
  put as putInStore,
  putMany as putManyInStore,
  release,
  remove as removeFromStore,
  rollbackTo,
  savepoint,
  setFrameTime as setStoredFrameTime,
  frameTime as storedFrameTime,
  tableName,
  type Store
} from '../store';
import type { StoreBackend } from '../store/backend';
import { cdefToComponent } from '../store/cdef';
import { isSqlite } from '../store/sqlite';
import type {
  CDef,
  ComponentDef,
  Components,
  EntityCache,
  EntityWithComponents,
  GenericEntity,
  InferComponentsFromCDefs
} from '../types';
import { ChangeConflictError, ChangeScope, TxFrame } from './changes';

export { ChangeConflictError, ChangeScope } from './changes';

const log = createLog('world');

// Create a Proxy wrapper around an entity object that intercepts
// component add/remove via property assignment.
const isDate = (value: unknown): value is Date =>
  Object.prototype.toString.call(value) === '[object Date]';

/**
 * A component's data as the store takes it: only its columns, with Dates as
 * ISO strings
 */
const toStored = (def: ComponentDef, data: Record<string, unknown>) => {
  const out: Record<string, unknown> = {};
  for (const { name } of def.component.columns) {
    const v = data[name];
    out[name] = isDate(v) ? v.toISOString() : v;
  }
  return out;
};

/**
 * Copies an entity's component onto another entity, replacing its own, if
 * the first has it
 */
const copyComponent = <T extends Components>(
  world: World<T>,
  def: ComponentDef,
  from: number,
  to: number
) => {
  const data = getFromStore(world.store, from, def.name);
  if (data) {
    putInStore(world.store, to, def.name, data);
  }
};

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

type CreateWorldOptions = Partial<CreateDatabaseOptions> & {
  allowRedefineDefinitions?: boolean;
  /**
   * Storage backend to use: `'memory'` (default when no path or SQLite option
   * is given), `'sqlite'`, or an already-opened `StoreBackend`. Requesting an
   * unavailable backend fails rather than falling back to memory.
   */
  backend?: StoreBackend | 'memory' | 'sqlite' | (string & {});
  dbType?: DatabaseType;
  /** How an EDL given to createWorld reads its includes and scripts */
  edl?: ExecuteOptions;
  /** Optional Host-supplied UUID for a new World (must match if reopening) */
  worldId?: string;
};

const hasSqliteOptions = (options: CreateWorldOptions): boolean =>
  options.path !== undefined ||
  options.type !== undefined ||
  options.dbType !== undefined ||
  options.opfs !== undefined ||
  options.readonly !== undefined ||
  options.walMode !== undefined ||
  options.clearExisting !== undefined ||
  options.enableTracing !== undefined ||
  options.cacheSize !== undefined ||
  options.pageSize !== undefined;

const wantsSqlite = (options: CreateWorldOptions): boolean =>
  options.backend === 'sqlite' || hasSqliteOptions(options);

const registerComponentDef = <TComponents extends Components>(
  world: World<TComponents>,
  cdef: CDef
): void => {
  // A definition the World already has keeps whether it is Play state and
  // buildable, unless this one says
  const stored = world.store.components.get(cdef.id);
  const component = defineInStore(
    world.store,
    cdefToComponent(
      cdef,
      cdef.playState ?? stored?.playState,
      cdef.buildable ?? stored?.buildable
    )
  );
  const table = tableName(component);

  const statementEntries = Object.entries(cdef.statements ?? {});
  if (statementEntries.length > 0 && !isSqlite(world.store.backend)) {
    throw new TypeError(
      `Component '${cdef.id}' defines custom SQL statements, which require the SQLite backend.`
    );
  }
  const statements = Object.fromEntries(
    statementEntries.map(([key, sql]) => [
      key,
      // a definition's own SQL names its table `tbl_<id>`
      world.db.prepare(sql.replaceAll(toTableName(cdef.id), table))
    ])
  );

  world.defs.set(cdef.id, {
    component,
    name: cdef.id,
    schema: cdef,
    statements,
    tableName: table
  });
};

/**
 * Defines components an EDL's `def` blocks declare, as a Migration does
 * before it reads atoms and entities: new ones are added, and one the World
 * already has is redefined, keeping whether it is Play state.
 */
export const defineComponentDefs = <TComponents extends Components>(
  world: World<TComponents>,
  cdefs: readonly CDef[]
): void => {
  inStoreSavepoint(world.store, 'ecs_define_components', () => {
    for (const cdef of cdefs) {
      registerComponentDef(world, cdef);
      if (!world.componentTypes.includes(cdef.id as keyof TComponents)) {
        world.componentTypes.push(cdef.id as keyof TComponents);
      }
    }
  });
};

export type { ScriptOwner } from '../edl/record';

export class World<TComponents extends Components> {
  private _db: Database | undefined;
  options: CreateWorldOptions;

  get db(): Database {
    if (this._db) {
      return this._db;
    }
    if (this.store) {
      return this.store.db;
    }
    throw new TypeError(
      'This World has no SQLite connection. Open it with a path or SQLite backend to use SQL APIs.'
    );
  }

  set db(value: Database | undefined) {
    this._db = value;
  }

  componentTypes: (keyof TComponents)[];
  dirtyEntities: Map<number, Set<keyof TComponents>>;
  entitiesToDelete: Set<number>;
  entityCache: EntityCache<TComponents>;
  defs: Map<string, ComponentDef>;
  /** The World's stable UUID */
  get worldId(): string {
    return this.store.backend.worldId();
  }

  /** The shared World layout this World is stored in */
  store!: Store;
  /**
   * World time: advanced by the Frame loop (`loop/`, by its `frameMs`) or
   * by `advanceTime`, never by the wall clock. Events are due by it.
   */
  time = 0;
  /** The Change Scope that writes join, while one is running */
  activeChanges: ChangeScope<TComponents> | undefined;
  /** The open Change Scope holding each entity it has touched */
  changeHolders: Map<number, ChangeScope<TComponents>>;
  /** Unified transaction/savepoint rollback stack driven by Store tx hooks */
  private txStack: TxFrame<TComponents>[] = [];
  /** True while `flush()` is running its internal `ecs_flush` savepoint */
  private flushing = false;

  constructor(options: CreateWorldOptions) {
    this.options = options;
    this.componentTypes = [];
    this.dirtyEntities = new Map<number, Set<keyof TComponents>>();
    this.entitiesToDelete = new Set<number>();
    this.entityCache = new Map();
    this.defs = new Map<string, ComponentDef>();
    this.activeChanges = undefined;
    this.changeHolders = new Map();
  }

  /**
   * Open a Change Scope: writes made inside `scope.run(fn)` can later be
   * committed into the pending changes, or discarded. See `ChangeScope`.
   */
  openChanges(): ChangeScope<TComponents> {
    return new ChangeScope(this);
  }

  /** Moves World time on, and keeps it with the World */
  advanceTime(delta: number) {
    this.setTime(this.time + delta);
  }

  /** Sets World time, and keeps it with the World */
  setTime(time: number) {
    this.time = time;
    setStoredFrameTime(this.store, time);
  }

  /** @internal Subscribes this World's rollback stack to Store transactions */
  attachStore() {
    onStoreTransaction(this.store, {
      onBegin: () => {
        this.txStack.push(new TxFrame(this, 'tx'));
      },
      onCommit: () => {
        // Discard frames down to the matching 'tx' frame
        for (let i = this.txStack.length - 1; i >= 0; i--) {
          if (this.txStack[i]!.kind === 'tx') {
            this.txStack.length = i;
            return;
          }
        }
        this.txStack.length = 0;
      },
      onRelease: name => {
        if (this.flushing && name === 'ecs_flush') {
          return;
        }
        for (let i = this.txStack.length - 1; i >= 0; i--) {
          if (
            this.txStack[i]!.kind === 'savepoint' &&
            this.txStack[i]!.name === name
          ) {
            // Merge this frame and any unreleased inner frames into the enclosing frame
            const enclosing = i > 0 ? this.txStack[i - 1] : undefined;
            if (enclosing) {
              for (let j = i; j < this.txStack.length; j++) {
                enclosing.mergeFrom(this.txStack[j]!);
              }
            }
            this.txStack.length = i;
            return;
          }
        }
      },
      onRollback: () => {
        for (let i = this.txStack.length - 1; i >= 0; i--) {
          if (this.txStack[i]!.kind === 'tx') {
            const target = this.txStack[i]!;
            for (let j = i + 1; j < this.txStack.length; j++) {
              target.mergeFrom(this.txStack[j]!);
            }
            this.txStack.length = i;
            target.restore(this);
            return;
          }
        }
        if (this.txStack.length > 0) {
          const target = this.txStack[0]!;
          for (let j = 1; j < this.txStack.length; j++) {
            target.mergeFrom(this.txStack[j]!);
          }
          this.txStack.length = 0;
          target.restore(this);
        }
      },
      onRollbackTo: name => {
        if (this.flushing && name === 'ecs_flush') {
          return;
        }
        for (let i = this.txStack.length - 1; i >= 0; i--) {
          if (
            this.txStack[i]!.kind === 'savepoint' &&
            this.txStack[i]!.name === name
          ) {
            const target = this.txStack[i]!;
            for (let j = i + 1; j < this.txStack.length; j++) {
              target.mergeFrom(this.txStack[j]!);
            }
            this.txStack.length = i;
            target.restore(this);
            return;
          }
        }
      },
      onSavepoint: name => {
        if (this.flushing && name === 'ecs_flush') {
          return;
        }
        this.txStack.push(new TxFrame(this, 'savepoint', name));
      }
    });
  }

  /**
   * Called before an entity's pending state changes. Inside a Change Scope it
   * records the entity's state first; it throws `ChangeConflictError` when
   * another open scope holds the entity.
   */
  noteChange(eid: number, created = false) {
    if (this.changeHolders.size > 0) {
      const holder = this.changeHolders.get(eid);
      if (holder && holder !== this.activeChanges) {
        throw new ChangeConflictError(eid);
      }
    }
    this.activeChanges?.noteChange(eid, created);
    if (created && this.txStack.length > 0) {
      this.txStack.at(-1)!.noteCreated(eid);
    }
  }

  /** @internal Records a ChangeScope registration made inside an open transaction */
  noteScopeEntry(scope: ChangeScope<TComponents>, eid: number) {
    if (this.txStack.length > 0) {
      this.txStack.at(-1)!.noteScopeEntry(scope, eid);
    }
  }

  /** @internal Preserves a removed component's data object ref for proxy-preserving rollback */
  noteRemovedComponent(
    eid: number,
    componentName: string,
    data: Record<string, unknown>
  ) {
    if (this.txStack.length > 0) {
      this.txStack.at(-1)!.noteRemovedComponent(eid, componentName, data);
    }
  }

  /**
   * Runs `fn` in a savepoint, and returns what it returns. If `fn` throws, or
   * `keep` is false, the savepoint is rolled back, and the World's memory
   * follows its file back:
   *
   * - the component definitions and World time are as they were;
   * - each entity `fn` changed has its pending state and cache entries back,
   *   the same data objects, so proxies held from before still work;
   * - writes pending from before, such as an open Change Scope's, stay
   *   pending.
   */
  inSavepoint<T>(name: string, fn: () => T, { keep = true } = {}): T {
    savepoint(this.store, name);
    let result: T;
    try {
      result = fn();
    } catch (error) {
      rollbackTo(this.store, name);
      throw error;
    }
    if (keep) {
      release(this.store, name);
    } else {
      rollbackTo(this.store, name);
    }
    return result;
  }

  /** Atoms and entities that own a Script, with the Script's source path */
  getScriptOwners(): ScriptOwner[] {
    return edlRecord(this).getScriptOwners();
  }

  /** Each Definition name the EDL gave, with the id of its entity */
  getDefinitionNames(): Map<string, number> {
    return edlRecord(this).getDefinitionNames();
  }

  /** The ordered base atoms an entity was built from (empty if none) */
  getEntityLineage(eid: number): string[] {
    return edlRecord(this).getEntityLineage(eid);
  }

  /** The ordered base atoms an atom extends, or undefined if no such atom */
  getAtomLineage(name: string): string[] | undefined {
    return edlRecord(this).getAtomLineage(name);
  }

  async open() {
    // If already open, do nothing (idempotent)
    if (this._db || this.store) {
      return;
    }

    const { backend } = this.options;
    if (backend !== undefined && typeof backend !== 'string') {
      if (hasSqliteOptions(this.options)) {
        throw new Error(
          'Cannot combine an explicit StoreBackend instance with SQLite options or a file path.'
        );
      }
      return;
    }

    if (
      typeof backend === 'string' &&
      backend !== 'memory' &&
      backend !== 'sqlite'
    ) {
      throw new Error(
        `Storage backend '${backend}' is not available. Falling back to memory is not allowed.`
      );
    }

    if (backend === 'memory') {
      if (hasSqliteOptions(this.options)) {
        throw new Error(
          "Cannot combine backend 'memory' with SQLite options or a file path."
        );
      }
      return;
    }

    if (!wantsSqlite(this.options)) {
      return;
    }

    this._db = await createDatabase({
      ...this.options,
      path: this.options.path || ':memory:',
      // `dbType` is the older spelling of `type`
      type: this.options.dbType ?? this.options.type ?? DatabaseType.BUN
    });
  }

  async close() {
    if (this.store) {
      closeStore(this.store);
    } else if (this._db) {
      this._db.close();
    }
  }

  isOpen() {
    return !!this.store || !!this._db;
  }

  create(initialComponents?: {
    [K in keyof TComponents]?: ComponentInput<TComponents[K]>;
  }): EntityWithComponents<TComponents, keyof TComponents> {
    const eid = createInStore(this.store);
    this.noteChange(eid, true);

    const entity: GenericEntity<TComponents> & Record<string, unknown> = {
      id: eid,
      world: this
    };

    this.entityCache.set(eid, {});

    if (initialComponents) {
      for (const [c, data] of Object.entries(initialComponents)) {
        const name = c as string;
        if (data) {
          // Apply default values from the component schema
          const dataWithDefaults = applyComponentDefaults(this, name, data);

          entity[name] = makeTrackedComponent(
            entity,
            name,
            dataWithDefaults,
            false
          );

          if (!this.dirtyEntities.has(eid)) {
            this.dirtyEntities.set(eid, new Set());
          }
          this.dirtyEntities.get(eid)!.add(name);
        }
      }
    }
    // Wrap in a Proxy that intercepts component add/remove via assignment
    const proxied = proxyEntity(this, entity);

    return proxied as EntityWithComponents<TComponents, keyof TComponents>;
  }

  /**
   * Clone an entity or entity ID including all components and their data
   *
   * @param entityOrId - The entity or entity ID to clone
   * @returns The cloned entity (with id only, no components loaded)
   */
  clone(
    entityOrId: EntityWithComponents<TComponents, keyof TComponents> | number
  ): GenericEntity<TComponents> {
    const sourceEid =
      typeof entityOrId === 'number' ? entityOrId : entityOrId.id;

    // Verify source entity exists
    const sourceEntity = this.get(sourceEid);
    if (!sourceEntity) {
      throw createEntityNotFoundError(sourceEid);
    }

    const newEid = inStoreSavepoint(this.store, 'ecs_clone', () => {
      const eid = createInStore(this.store);
      for (const def of this.defs.values()) {
        copyComponent(this, def, sourceEid, eid);
      }
      return eid;
    });

    return { id: newEid, world: this };
  }

  /**
   * Copy all components from one entity to another entity
   *
   * @param source - The source entity or entity ID to copy from
   * @param target - The target entity or entity ID to copy to
   * @returns The target entity with copied components
   */
  copy(
    source: EntityWithComponents<TComponents, keyof TComponents> | number,
    target: EntityWithComponents<TComponents, keyof TComponents> | number
  ): EntityWithComponents<TComponents, keyof TComponents> {
    // Resolve EIDs
    const sourceEid = typeof source === 'number' ? source : source.id;
    const targetEid = typeof target === 'number' ? target : target.id;

    // Verify existence
    if (!this.get(sourceEid)) {
      throw createEntityNotFoundError(sourceEid);
    }
    if (!this.get(targetEid)) {
      throw createEntityNotFoundError(targetEid);
    }

    this.noteChange(targetEid);
    if (this.txStack.length > 0) {
      this.txStack.at(-1)!.noteDeleted(this, targetEid);
    }

    inStoreSavepoint(this.store, 'ecs_copy', () => {
      for (const def of this.defs.values()) {
        copyComponent(this, def, sourceEid, targetEid);
      }
    });

    // Invalidate caches for target since DB has been updated directly
    this.entityCache.delete(targetEid);
    this.dirtyEntities.delete(targetEid);

    // Return DB entity reference (id/world only)
    return { id: targetEid, world: this } as unknown as EntityWithComponents<
      TComponents,
      keyof TComponents
    >;
  }

  /**
   * Returns an entity instance by its id. This does not include any components.
   *
   * @param id - The id of the entity to return
   * @returns The entity instance, or null if the entity does not exist or
   * is deleted and waiting for the next flush
   */
  get(id: number): GenericEntity<TComponents> | null {
    if (!this.store) {
      throw createWorldNotInitializedError();
    }
    return !this.entitiesToDelete.has(id) && existsInStore(this.store, id)
      ? ({ id, world: this } as GenericEntity<TComponents>)
      : null;
  }

  /**
   * Mark an entity for deletion
   * @param entity
   * @returns
   */
  delete(entity: { id: number }) {
    const { id } = entity;
    this.noteChange(id);
    if (this.txStack.length > 0) {
      this.txStack.at(-1)!.noteDeleted(this, id);
    }

    // Mark entity for deletion instead of immediate deletion
    this.entitiesToDelete.add(id);

    // Clean up caches
    this.entityCache.delete(id);
    this.dirtyEntities.delete(id);

    return null;
  }

  /**
   * Query a single entity
   * @param options
   * @returns
   */
  query<W extends readonly (keyof TComponents)[] = []>(
    options: QueryOptions<TComponents> & { with?: W }
  ): EntityWithComponents<TComponents, W[number]> | null {
    return queryEntity(this, options) as EntityWithComponents<
      TComponents,
      W[number]
    > | null;
  }

  /**
   * Query multiple entities
   * @param options
   * @returns
   */
  queryAll<W extends readonly (keyof TComponents)[] = []>(
    options?: QueryOptions<TComponents> & { with?: W }
  ): EntityWithComponents<TComponents, W[number]>[] {
    return queryEntities(this, options) as EntityWithComponents<
      TComponents,
      W[number]
    >[];
  }

  /**
   * Query an iterator over the entities
   * @param options
   * @returns
   */
  queryIterator<W extends readonly (keyof TComponents)[]>(
    options: QueryOptions<TComponents> & { with: W }
  ) {
    return queryEntitiesIterator(this, options);
  }

  /**
   * Execute EDL script on the world
   *
   * @param edl
   */
  executeEDL(edl: string, options?: ExecuteOptions) {
    executeEDL(this, edl, options);
  }

  flush(): World<TComponents> {
    const { changeHolders, defs, entityCache } = this;

    // an open Change Scope's entities stay pending until it closes
    const dirtyEntities = new Map(
      [...this.dirtyEntities].filter(([eid]) => !changeHolders.has(eid))
    );
    const entitiesToDelete = new Set(
      [...this.entitiesToDelete].filter(eid => !changeHolders.has(eid))
    );

    const removedCache: [Record<string, unknown>, string][] = [];
    const written: { exists?: boolean }[] = [];

    this.flushing = true;
    try {
      inStoreSavepoint(this.store, 'ecs_flush', () => {
        // Handle entity deletions first
        for (const eid of entitiesToDelete) {
          deleteInStore(this.store, eid);
          dirtyEntities.delete(eid);
        }

        // Writes are grouped by component, so each component's are a few
        // multi-row statements rather than one per entity
        const writes = new Map<string, [number, Record<string, unknown>][]>();
        for (const [eid, components] of dirtyEntities) {
          const cache = entityCache.get(eid);
          if (!cache) {
            continue;
          }
          for (const c of components) {
            const name = c as string;
            const entry = cache[name];
            if (!defs.has(name)) {
              throw createComponentNotFoundError(name, eid);
            }
            if (!entry) {
              continue;
            }
            if (entry.exists === false && entry.data === null) {
              removeFromStore(this.store, eid, name);
              removedCache.push([cache as Record<string, unknown>, name]);
              continue;
            }
            const rows = writes.get(name) ?? [];
            rows.push([
              eid,
              toStored(defs.get(name)!, entry.data as Record<string, unknown>)
            ]);
            writes.set(name, rows);
            written.push(entry);
          }
        }
        for (const [name, rows] of writes) {
          putManyInStore(this.store, name, rows);
        }
      });
    } finally {
      this.flushing = false;
    }

    // Apply in-memory cache/tracking updates only after the Store flush succeeds
    if (this.txStack.length > 0) {
      this.txStack.at(-1)!.noteFlushed(dirtyEntities, entitiesToDelete);
    }
    for (const [cache, name] of removedCache) {
      delete cache[name];
    }
    for (const entry of written) {
      entry.exists = true;
    }
    for (const eid of dirtyEntities.keys()) {
      this.dirtyEntities.delete(eid);
    }
    for (const eid of entitiesToDelete) {
      entityCache.delete(eid);
      this.dirtyEntities.delete(eid);
      this.entitiesToDelete.delete(eid);
    }

    return this;
  }

  loadFromJSON(json: unknown, options: LoadFromJSONOptions = {}) {
    sharedLoadFromJSON(this, json, options);
  }

  saveToJSON(options: SaveToJSONOptions = {}) {
    return sharedSaveToJSON(this, options);
  }

  async saveToPath(path: string) {
    // Verify SQLite export support before touching any existing file at `path`
    const db = this.db;
    if (await Bun.file(path).exists()) {
      await Bun.file(path).delete();
    }
    await db.saveToPath(path);
  }
}

// Create world with component definitions
// Typed overloads for better component inference
export async function createWorld<const TDefs extends readonly CDef[]>(
  componentDefs: TDefs,
  options?: CreateWorldOptions
): Promise<World<InferComponentsFromCDefs<TDefs>>>;
export async function createWorld(
  componentDefs: CDef[],
  options?: CreateWorldOptions
): Promise<World<Components>>;
export async function createWorld<
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- untyped EDL worlds must allow arbitrary component access
  TComponents extends Record<string, any> = Record<string, any>
>(edl: string, options?: CreateWorldOptions): Promise<World<TComponents>>;
export async function createWorld(
  componentDefs: CDef[] | string,
  options?: CreateWorldOptions
) {
  // Support creating a world from an EDL string by parsing component defs
  if (typeof componentDefs === 'string') {
    const defs = parseDefsFromEDL(componentDefs);

    const world = new World(options || {});
    await world.open();
    await initialiseWorldDb(world, defs, options);
    // Build its atoms and entities, if it has any; one with only `def`s
    // leaves the world unbuilt, for a later executeEDL
    const nodes = parseNodes(componentDefs);
    if (nodes.some(node => node.type !== 'component')) {
      executeEDL(world, componentDefs, options?.edl);
    }
    return world;
  }

  const world = new World(options || {});
  await world.open();
  await initialiseWorldDb(world, componentDefs, options);
  return world;
}

const initialiseWorldDb = async <TComponents extends Components>(
  world: World<TComponents>,
  componentDefs: readonly CDef[],
  options?: CreateWorldOptions
) => {
  const explicitBackend =
    options?.backend && typeof options.backend !== 'string'
      ? options.backend
      : undefined;
  const storeOpts =
    options?.worldId === undefined ? {} : { worldId: options.worldId };
  const source =
    explicitBackend ??
    (world.isOpen() ? world.db : undefined) ??
    memoryBackend(storeOpts);
  try {
    world.store = openStore(source, storeOpts);
  } catch (error) {
    // such as a file from a newer storage format, which is left unchanged
    await world.close();
    throw error;
  }
  const allowRedefineDefinitions = options?.allowRedefineDefinitions ?? true;

  if (isSqlite(world.store.backend)) {
    world.db = world.store.backend.db;
  }
  world.time = storedFrameTime(world.store);
  world.attachStore();

  // Check for duplicate component definitions
  const seenIds = new Set<string>();
  for (const def of componentDefs) {
    if (seenIds.has(allowRedefineDefinitions ? def.hash : def.id)) {
      throw createDuplicateComponentDefinitionError(def);
    }
    seenIds.add(allowRedefineDefinitions ? def.hash : def.id);
  }

  // Register all components in a single transaction
  inStoreSavepoint(world.store, 'ecs_define_components', () => {
    for (const def of componentDefs) {
      registerComponentDef(world, def);
    }
  });

  world.componentTypes = componentDefs.map(
    def => def.id
  ) as (keyof TComponents)[];
};

export const saveWorld = async <T extends Components>(
  world: World<T>,
  path: string
) => {
  await world.saveToPath(path);
};

/**
 * Loads an existing world database from a file path with component compatibility validation
 */
export const loadWorld = async <TDefs extends readonly CDef[]>(
  componentDefs: TDefs,
  path: string,
  options?: Omit<CreateWorldOptions, 'path'>
): Promise<World<InferComponentsFromCDefs<TDefs>>> => {
  if (options?.backend !== undefined && options.backend !== 'sqlite') {
    throw new Error(
      'loadWorld loads a SQLite file and cannot be used with a non-SQLite backend.'
    );
  }

  // Check if the database file exists
  if (!(await Bun.file(path).exists())) {
    throw new Error(`Database file not found: ${path}`);
  }

  // Create world with the existing database file
  const world = new World({ ...options, path } as CreateWorldOptions);
  await world.open();
  await initialiseWorldDb(world, componentDefs, options);
  return world as World<InferComponentsFromCDefs<TDefs>>;
};
