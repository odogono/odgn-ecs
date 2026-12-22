import { StoreError } from '../../store';
import type { Components, GenericEntity } from '../../types';
import { validateComponentProperty } from '../defaults';

const markDirty = <T extends Components>(
  world: GenericEntity<T>['world'],
  id: number,
  componentName: keyof T
) => {
  if (!world.dirtyEntities.has(id)) {
    world.dirtyEntities.set(id, new Set());
  }
  world.dirtyEntities.get(id)!.add(componentName);
};

export const makeTrackedComponent = <
  TWorldComponents extends Components,
  TComponentName extends keyof TWorldComponents
>(
  entity: GenericEntity<TWorldComponents>,
  componentName: TComponentName,
  data: TWorldComponents[TComponentName],
  exists = true,
  /**
   * `read` when the data has just been loaded from the database by a query;
   * `write` when the caller is setting the component's value.
   */
  mode: 'read' | 'write' = 'write'
): TWorldComponents[TComponentName] => {
  const { id, world } = entity;

  // Ensure id is defined
  if (id === undefined) {
    throw new Error('Entity ID is required');
  }

  if (mode === 'write') {
    world.noteChange(id);
  }

  let cache = world.entityCache.get(id);
  if (!cache) {
    cache = {};
    world.entityCache.set(id, cache);
  }

  // Every copy of this entity hands out the same data object for a component,
  // so a change made through one copy is seen, and saved, through all of them.
  // A query (`read`) must not overwrite unsaved changes with what it loaded.
  const cached = cache[componentName];
  const isDirty = world.dirtyEntities.get(id)?.has(componentName) ?? false;
  let tracked = data as Record<PropertyKey, unknown>;
  if (cached && typeof cached.data === 'object' && cached.data !== null) {
    tracked = cached.data as Record<PropertyKey, unknown>;
    const keepPending = mode === 'read' && isDirty;
    if (!keepPending && tracked !== data) {
      // Overwrite in place, deleting only keys `data` lacks: deleting every
      // key would make the engine give up the object's fast layout
      const fresh = data as Record<PropertyKey, unknown>;
      for (const key of Object.keys(tracked)) {
        if (!(key in fresh)) {
          delete tracked[key];
        }
      }
      Object.assign(tracked, fresh);
    }
    // A stored row can confirm existence, but a read must leave a component
    // re-added after removal marked as new (exists: false) until flush.
    if (!keepPending) {
      cached.exists = mode === 'read' ? cached.exists || exists : exists;
    }
  } else {
    cache[componentName] = {
      data,
      exists
    };
  }

  return new Proxy(tracked, {
    defineProperty(target, prop, descriptor) {
      let nextDescriptor = descriptor;
      if (typeof prop === 'string') {
        const def = world.defs.get(componentName as string);
        if (def) {
          if ('get' in descriptor || 'set' in descriptor) {
            throw new StoreError(
              'invalid_value',
              `Component '${def.name}' property '${prop}' must be a data property.`
            );
          }
          const raw = 'value' in descriptor ? descriptor.value : target[prop];
          const next = validateComponentProperty(
            def.name,
            def.component.columns,
            prop,
            raw
          );
          if ('value' in descriptor || !(prop in target)) {
            nextDescriptor = { ...descriptor, value: next };
          }
        }
      }
      world.noteChange(id);
      const ok = Reflect.defineProperty(target, prop, nextDescriptor);
      if (ok) {
        markDirty(world, id, componentName);
      }
      return ok;
    },
    deleteProperty(target, prop) {
      if (typeof prop === 'string') {
        const def = world.defs.get(componentName as string);
        if (def) {
          const next = validateComponentProperty(
            def.name,
            def.component.columns,
            prop,
            undefined
          );
          world.noteChange(id);
          target[prop] = next;
          markDirty(world, id, componentName);
          return true;
        }
      }
      world.noteChange(id);
      const deleted = Reflect.deleteProperty(target, prop);
      if (deleted) {
        markDirty(world, id, componentName);
      }
      return deleted;
    },
    set(target, prop, value) {
      let next = value;
      if (typeof prop === 'string') {
        const def = world.defs.get(componentName as string);
        if (def) {
          next = validateComponentProperty(
            def.name,
            def.component.columns,
            prop,
            value
          );
        }
      }
      world.noteChange(id);
      target[prop] = next;
      markDirty(world, id, componentName);
      return true;
    }
  }) as TWorldComponents[TComponentName];
};
