import type { Components, EntityWithComponents, GenericEntity } from '../types';
import { applyComponentDefaults } from './defaults';
import { makeTrackedComponent } from './helpers/make-tracked';

const attachComponent = <
  TWorldComponents extends Components,
  TComponentName extends keyof TWorldComponents
>(
  entity: GenericEntity<TWorldComponents>,
  componentName: TComponentName,
  dataWithDefaults: TWorldComponents[TComponentName]
) => {
  const { id, world } = entity;
  // Check if component already exists and has been persisted
  const existingComponent =
    world.entityCache.get(id)?.[componentName as string];
  const isUpdate = existingComponent !== undefined && existingComponent.exists;

  (entity as Record<PropertyKey, unknown>)[componentName] =
    makeTrackedComponent(
      entity,
      componentName,
      dataWithDefaults,
      isUpdate // mark as existing if updating, new if adding
    ) as TWorldComponents[TComponentName];

  if (!world.dirtyEntities.has(id)) {
    world.dirtyEntities.set(id, new Set());
  }
  world.dirtyEntities.get(id)!.add(componentName);
};

export const addComponent = <
  TWorldComponents extends Components,
  TComponentName extends keyof TWorldComponents
>(
  entity: GenericEntity<TWorldComponents>,
  componentName: TComponentName,
  data: TWorldComponents[TComponentName]
): EntityWithComponents<TWorldComponents, TComponentName> => {
  const { id, world } = entity;

  // Ensure id is defined
  if (id === undefined) {
    throw new Error('Entity ID is required');
  }

  // Apply default values from the component schema
  const dataWithDefaults = applyComponentDefaults(
    world,
    componentName as string,
    data as Record<string, unknown>
  ) as TWorldComponents[TComponentName];

  attachComponent(entity, componentName, dataWithDefaults);

  return entity as EntityWithComponents<TWorldComponents, TComponentName>;
};

export const addComponents = <
  TWorldComponents extends Components,
  TComponentData extends Partial<{
    [K in keyof TWorldComponents]: TWorldComponents[K];
  }>
>(
  entity: GenericEntity<TWorldComponents>,
  components: TComponentData
): EntityWithComponents<
  TWorldComponents,
  keyof TComponentData & keyof TWorldComponents
> => {
  // Ensure id is defined
  if (entity.id === undefined) {
    throw new Error('Entity ID is required');
  }

  // Validate and prepare every component before mutating the entity
  const prepared: [
    keyof TWorldComponents,
    TWorldComponents[keyof TWorldComponents]
  ][] = [];
  for (const [componentName, data] of Object.entries(components)) {
    prepared.push([
      componentName as keyof TWorldComponents,
      applyComponentDefaults(
        entity.world,
        componentName,
        data as Record<string, unknown>
      ) as TWorldComponents[keyof TWorldComponents]
    ]);
  }

  // Each component replaces any existing one on the entity
  for (const [componentName, dataWithDefaults] of prepared) {
    attachComponent(entity, componentName, dataWithDefaults);
  }

  return entity as EntityWithComponents<
    TWorldComponents,
    keyof TComponentData & keyof TWorldComponents
  >;
};
