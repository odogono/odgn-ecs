import {
  deleteEntity,
  exists as existsInStore,
  get as getFromStore
} from '../store';
import type { ComponentDef, Components } from '../types';
import type { World } from './index';

/** What an entity's pending state was before a Change Scope first touched it */
type EntitySnapshot = {
  /** The entity was created inside the scope */
  created: boolean;
  deleting: boolean;
  dirty?: Set<PropertyKey>;
  /** The cache entries, each with its data object and a copy of its fields */
  entries?: Map<
    string,
    { data: Record<string, unknown> | null; exists: boolean; fields: unknown }
  >;
};

/** A write touched an entity that another open Change Scope holds */
export class ChangeConflictError extends Error {
  readonly eid: number;
  constructor(eid: number) {
    super(`Entity ${eid} is held by another change scope`);
    this.name = 'ChangeConflictError';
    this.eid = eid;
  }
}

/**
 * A group of pending changes that is committed into the World's pending
 * changes, or discarded as if it never happened. Writes join it inside
 * `run`. Each entity it touches is held until it closes: another scope's
 * write to it, or one outside any scope, throws `ChangeConflictError`, and
 * `flush()` leaves its changes pending.
 */
export class ChangeScope<TComponents extends Components = Components> {
  readonly world: World<TComponents>;
  private snapshots = new Map<number, EntitySnapshot>();
  private open = true;

  constructor(world: World<TComponents>) {
    this.world = world;
  }

  get isOpen() {
    return this.open;
  }

  /** The entities this scope has touched */
  get entities(): number[] {
    return [...this.snapshots.keys()];
  }

  /** Run `fn` with its writes joining this scope */
  run<R>(fn: () => R): R {
    if (!this.open) {
      throw new Error('Change scope is closed');
    }
    const { world } = this;
    const previous = world.activeChanges;
    world.activeChanges = this as unknown as ChangeScope<TComponents>;
    try {
      return fn();
    } finally {
      world.activeChanges = previous;
    }
  }

  /** Keep this scope's changes as the World's pending changes */
  commit() {
    this.close();
  }

  /** Put every entity this scope touched back as it was before */
  discard() {
    if (!this.open) {
      return;
    }
    const { world } = this;
    for (const [eid, snapshot] of this.snapshots) {
      if (snapshot.created) {
        deleteEntity(world.store, eid);
        world.entityCache.delete(eid);
        world.dirtyEntities.delete(eid);
        world.entitiesToDelete.delete(eid);
        continue;
      }
      restore(world, eid, snapshot);
    }
    this.close();
  }

  private close() {
    if (!this.open) {
      return;
    }
    this.open = false;
    for (const eid of this.snapshots.keys()) {
      if (this.world.changeHolders.get(eid) === this) {
        this.world.changeHolders.delete(eid);
      }
    }
    this.snapshots.clear();
  }

  /** @internal Called by the World before an entity's pending state changes */
  noteChange(eid: number, created = false) {
    if (this.snapshots.has(eid)) {
      return;
    }
    const { world } = this;
    this.snapshots.set(eid, snapshotOf(world, eid, created));
    world.changeHolders.set(eid, this as unknown as ChangeScope<TComponents>);
    world.noteScopeEntry(this as unknown as ChangeScope<TComponents>, eid);
  }

  /** @internal Undoes a scope registration added inside a rolled-back transaction */
  undoNote(eid: number) {
    this.snapshots.delete(eid);
    if (this.world.changeHolders.get(eid) === this) {
      this.world.changeHolders.delete(eid);
    }
  }
}

/**
 * One frame on `World`'s transaction/savepoint rollback stack.
 *
 * Only entities that were ALREADY dirty or queued for deletion when the
 * transaction or savepoint opened are snapshotted up front. Clean entities
 * mutated inside the frame are tracked by `(eid, component)` with zero
 * cloning on the happy path; if rollback occurs, their cached data objects
 * are refilled in-place from the rolled-back Store to preserve proxy identity.
 */
export class TxFrame<TComponents extends Components = Components> {
  readonly componentTypes: (keyof TComponents)[];
  readonly created = new Set<number>();
  readonly defs: Map<string, ComponentDef>;
  readonly deleted = new Set<number>();
  readonly deletedCaches = new Map<
    number,
    Record<string, { data: unknown; exists: boolean }>
  >();
  readonly flushedDeleted: Set<number>[] = [];
  readonly flushedDirty: Map<number, Set<keyof TComponents>>[] = [];
  readonly kind: 'savepoint' | 'tx';
  readonly name: string | undefined;
  readonly priorDirty = new Map<number, EntitySnapshot>();
  readonly removedData = new Map<
    number,
    Map<string, Record<string, unknown>>
  >();
  readonly scopeEntries: [ChangeScope<TComponents>, number][] = [];
  readonly time: number;

  constructor(
    world: World<TComponents>,
    kind: 'savepoint' | 'tx',
    name?: string
  ) {
    this.kind = kind;
    this.name = name;
    this.time = world.time;
    this.defs = new Map(world.defs);
    this.componentTypes = [...world.componentTypes];

    // Snapshot only entities that already have pending writes or deletions
    for (const eid of world.dirtyEntities.keys()) {
      this.priorDirty.set(eid, snapshotOf(world, eid, false));
    }
    for (const eid of world.entitiesToDelete) {
      if (!this.priorDirty.has(eid)) {
        this.priorDirty.set(eid, snapshotOf(world, eid, false));
      }
    }
  }

  noteCreated(eid: number) {
    this.created.add(eid);
  }

  noteScopeEntry(scope: ChangeScope<TComponents>, eid: number) {
    this.scopeEntries.push([scope, eid]);
  }

  noteRemovedComponent(
    eid: number,
    componentName: string,
    data: Record<string, unknown>
  ) {
    if (this.created.has(eid) || this.priorDirty.has(eid)) {
      return;
    }
    let map = this.removedData.get(eid);
    if (!map) {
      map = new Map();
      this.removedData.set(eid, map);
    }
    if (!map.has(componentName)) {
      map.set(componentName, data);
    }
  }

  noteDeleted(world: World<TComponents>, eid: number) {
    if (this.created.has(eid) || this.priorDirty.has(eid)) {
      return;
    }
    this.deleted.add(eid);
    if (!this.deletedCaches.has(eid)) {
      const cache = world.entityCache.get(eid);
      if (cache) {
        this.deletedCaches.set(
          eid,
          cache as Record<string, { data: unknown; exists: boolean }>
        );
      }
    }
  }

  noteFlushed(
    dirty: Map<number, Set<keyof TComponents>>,
    deleted: Set<number>
  ) {
    if (dirty.size > 0) {
      this.flushedDirty.push(dirty);
    }
    if (deleted.size > 0) {
      this.flushedDeleted.push(deleted);
    }
  }

  /** Merges an inner released savepoint's tracking into this enclosing frame */
  mergeFrom(inner: TxFrame<TComponents>) {
    for (const eid of inner.created) {
      if (!this.priorDirty.has(eid)) {
        this.created.add(eid);
      }
    }
    for (const eid of inner.deleted) {
      if (!this.created.has(eid) && !this.priorDirty.has(eid)) {
        this.deleted.add(eid);
      }
    }
    for (const [eid, cache] of inner.deletedCaches) {
      if (
        !this.created.has(eid) &&
        !this.priorDirty.has(eid) &&
        !this.deletedCaches.has(eid)
      ) {
        this.deletedCaches.set(eid, cache);
      }
    }
    for (const map of inner.flushedDirty) {
      this.flushedDirty.push(map);
    }
    for (const set of inner.flushedDeleted) {
      this.flushedDeleted.push(set);
    }
    for (const [eid, comps] of inner.removedData) {
      if (this.created.has(eid) || this.priorDirty.has(eid)) {
        continue;
      }
      let target = this.removedData.get(eid);
      if (!target) {
        target = new Map();
        this.removedData.set(eid, target);
      }
      for (const [name, data] of comps) {
        if (!target.has(name)) {
          target.set(name, data);
        }
      }
    }
    for (const entry of inner.scopeEntries) {
      this.scopeEntries.push(entry);
    }
  }

  /** Restores World memory to match the rolled-back Store */
  restore(world: World<TComponents>) {
    world.time = this.time;
    world.defs.clear();
    for (const [k, v] of this.defs) {
      world.defs.set(k, v);
    }
    world.componentTypes.splice(0, Infinity, ...this.componentTypes);

    for (const eid of this.created) {
      world.entityCache.delete(eid);
      world.dirtyEntities.delete(eid);
      world.entitiesToDelete.delete(eid);
    }

    for (const [scope, eid] of this.scopeEntries) {
      scope.undoNote(eid);
    }

    // Collect every clean entity touched (still dirty, queued for delete,
    // flushed, or deleted/copied inside this frame) and refill from Store.
    const touched = new Map<number, Set<string> | 'all'>();
    const markAll = (eid: number) => {
      if (!this.created.has(eid) && !this.priorDirty.has(eid)) {
        touched.set(eid, 'all');
      }
    };
    const markDirty = (map: Map<number, Set<keyof TComponents>>) => {
      for (const [eid, comps] of map) {
        if (this.created.has(eid) || this.priorDirty.has(eid)) {
          continue;
        }
        const cur = touched.get(eid);
        if (cur === 'all') {
          continue;
        }
        if (cur) {
          for (const c of comps) {
            cur.add(c as string);
          }
        } else {
          touched.set(eid, new Set([...comps] as string[]));
        }
      }
    };

    markDirty(world.dirtyEntities);
    for (const map of this.flushedDirty) {
      markDirty(map);
    }
    for (const eid of world.entitiesToDelete) {
      markAll(eid);
    }
    for (const set of this.flushedDeleted) {
      for (const eid of set) {
        markAll(eid);
      }
    }
    for (const eid of this.deleted) {
      markAll(eid);
    }

    for (const [eid, comps] of touched) {
      world.entitiesToDelete.delete(eid);
      if (!existsInStore(world.store, eid)) {
        world.entityCache.delete(eid);
        world.dirtyEntities.delete(eid);
        continue;
      }
      let cache = world.entityCache.get(eid) as
        Record<string, { data: unknown; exists: boolean }> | undefined;
      if (!cache) {
        const stashed = this.deletedCaches.get(eid);
        if (stashed) {
          cache = stashed;
          world.entityCache.set(eid, cache as never);
        }
      }
      const dirty = world.dirtyEntities.get(eid);
      const names =
        comps === 'all'
          ? [
              ...new Set([
                ...(cache ? Object.keys(cache) : []),
                ...(dirty ? ([...dirty] as string[]) : [])
              ])
            ]
          : [...comps];

      for (const name of names) {
        dirty?.delete(name as keyof TComponents);
        const stored = world.store.components.has(name)
          ? getFromStore(world.store, eid, name)
          : undefined;
        if (stored !== undefined) {
          if (cache) {
            const entry = cache[name];
            const stashedData = this.removedData.get(eid)?.get(name);
            const targetObj =
              entry && entry.data !== null && typeof entry.data === 'object'
                ? (entry.data as Record<string, unknown>)
                : stashedData;
            if (targetObj) {
              for (const key of Object.keys(targetObj)) {
                if (!(key in stored)) {
                  delete targetObj[key];
                }
              }
              Object.assign(targetObj, stored);
              cache[name] = { data: targetObj, exists: true };
            } else {
              cache[name] = { data: stored, exists: true };
            }
          }
        } else if (cache) {
          delete cache[name];
        }
      }
      if (dirty && dirty.size === 0) {
        world.dirtyEntities.delete(eid);
      }
    }

    for (const [eid, snapshot] of this.priorDirty) {
      restore(world, eid, snapshot);
    }
  }
}

const snapshotOf = <TComponents extends Components>(
  world: World<TComponents>,
  eid: number,
  created: boolean
): EntitySnapshot => {
  const cache = world.entityCache.get(eid);
  const snapshot: EntitySnapshot = {
    created,
    deleting: world.entitiesToDelete.has(eid),
    dirty: world.dirtyEntities.has(eid)
      ? new Set(world.dirtyEntities.get(eid))
      : undefined
  };
  if (cache && !created) {
    snapshot.entries = new Map();
    for (const [name, entry] of Object.entries(cache)) {
      if (!entry) {
        continue;
      }
      const data = entry.data as Record<string, unknown> | null;
      snapshot.entries.set(name, {
        data,
        exists: entry.exists,
        fields: data === null ? null : structuredClone({ ...data })
      });
    }
  }
  return snapshot;
};

const restore = <TComponents extends Components>(
  world: World<TComponents>,
  eid: number,
  snapshot: EntitySnapshot
) => {
  if (snapshot.entries) {
    const cache: Record<string, unknown> = {};
    for (const [name, { data, exists, fields }] of snapshot.entries) {
      // restore the same data object, so tracked proxies still see it
      if (data !== null) {
        for (const key of Object.keys(data)) {
          delete data[key];
        }
        Object.assign(data, fields);
      }
      cache[name] = { data, exists };
    }
    world.entityCache.set(eid, cache as never);
  } else {
    world.entityCache.delete(eid);
  }

  if (snapshot.dirty) {
    world.dirtyEntities.set(eid, new Set(snapshot.dirty) as never);
  } else {
    world.dirtyEntities.delete(eid);
  }

  if (snapshot.deleting) {
    world.entitiesToDelete.add(eid);
  } else {
    world.entitiesToDelete.delete(eid);
  }
};
