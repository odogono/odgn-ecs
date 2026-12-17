import type { Components, GenericEntity } from '../types';

/**
 * Mark a component for deferred deletion (will be deleted on next flush)
 * This follows the same pattern as addComponent
 */
export const removeComponent = <
  TWorldComponents extends Components,
  TComponentName extends keyof TWorldComponents
>(
  entity: GenericEntity<TWorldComponents>,
  componentName: TComponentName
): void => {
  const { id, world } = entity;

  // Ensure id is defined
  if (id === undefined) {
    throw new Error('Entity ID is required');
  }

  world.noteChange(id);

  // Mark component for deletion in cache
  let cache = world.entityCache.get(id);
  if (!cache) {
    cache = {};
    world.entityCache.set(id, cache);
  }
  const cacheEntry = cache[componentName as string];
  if (cacheEntry) {
    if (cacheEntry.data !== null && typeof cacheEntry.data === 'object') {
      world.noteRemovedComponent(
        id,
        componentName as string,
        cacheEntry.data as Record<string, unknown>
      );
    }
    cacheEntry.exists = false; // Mark as deleted
    cacheEntry.data = null; // Clear the data
  } else {
    cache[componentName] = { data: null, exists: false };
  }

  // Remove from entity object
  delete (entity as Record<PropertyKey, unknown>)[componentName];

  // Mark entity as dirty for this component
  if (!world.dirtyEntities.has(id)) {
    world.dirtyEntities.set(id, new Set());
  }
  world.dirtyEntities.get(id)!.add(componentName);
};
