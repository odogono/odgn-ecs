import type { ComponentData } from './compile';
import type { ComposedEntity } from './compose';
import {
  EDLCircularReferenceError,
  EDLMissingComponentError,
  EDLMissingPropertyError,
  EDLUnknownEntityReferenceError,
  type EDLError
} from './errors';
import { isReference, type EDLReference } from './grammar-types';

type Visit = (ref: EDLReference, path: string[]) => unknown;
export const walk = (
  value: unknown,
  visit: Visit,
  path: string[] = []
): unknown => {
  if (isReference(value)) {
    return visit(value, path);
  }
  if (Array.isArray(value)) {
    return value.map((v, i) => walk(v, visit, [...path, String(i)]));
  }
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [k, walk(v, visit, [...path, k])])
    );
  }
  return value;
};

// Always step through the original merged data. A path may end at a
// Reference, but may not step through one. Siblings have separate chains.
export const resolvePaths = (
  entities: ComposedEntity[],
  errors: EDLError[]
) => {
  const named = new Map<string, ComposedEntity>();
  const ambiguous = new Set<string>();
  for (const entity of entities) {
    if (!entity.name) {
      continue;
    }
    if (named.has(entity.name)) {
      ambiguous.add(entity.name);
    }
    named.set(entity.name, entity);
  }
  const cache = new Map<EDLReference, unknown>();
  const active = new Set<EDLReference>();
  const resolve =
    (owner: ComposedEntity): Visit =>
    (ref, path) => {
      if (cache.has(ref)) {
        return cache.get(ref);
      }
      const fail = (kind: string, error: EDLError) => {
        errors.push(error.at(kind, ref.location!, owner.name, path));
        return undefined;
      };
      if (active.has(ref)) {
        return fail('circular', new EDLCircularReferenceError(ref.path));
      }
      const [name = '', component, ...keys] = ref.path.slice(1).split('.');
      if (ambiguous.has(name)) {
        return undefined;
      }
      const target = named.get(name);
      if (!target) {
        return fail(
          'unknown_reference',
          new EDLUnknownEntityReferenceError(name, { ref: ref.path })
        );
      }
      if (!component) {
        return ref;
      }
      if (!Object.hasOwn(target.components, component)) {
        return fail(
          'missing_component',
          new EDLMissingComponentError(name, component)
        );
      }
      let value: unknown = target.components[component];
      for (const key of keys) {
        const numeric = /^-?\d+$/.test(key);
        if (
          !value ||
          typeof value !== 'object' ||
          isReference(value) ||
          Array.isArray(value) !== numeric ||
          !Object.hasOwn(value, key)
        ) {
          return fail(
            'missing_property',
            new EDLMissingPropertyError(name, [component, ...keys].join('.'))
          );
        }
        value = (value as Record<string, unknown>)[key];
      }
      active.add(ref);
      const result = walk(value, resolve(target), [component, ...keys]);
      active.delete(ref);
      cache.set(ref, result);
      return result;
    };
  return entities.map(e => ({
    ...e,
    components: walk(e.components, resolve(e)) as ComponentData
  }));
};

export const liveReferences = (
  entities: readonly ComposedEntity[],
  missing: Set<string>,
  build: boolean
) => {
  const errors: EDLError[] = [];
  if (missing.size) {
    for (const entity of entities) {
      if (entity.name ? missing.has(entity.name) : !build) {
        continue;
      }
      walk(entity.components, (ref, path) => {
        const name = ref.path.slice(1);
        if (missing.has(name)) {
          errors.push(
            new EDLUnknownEntityReferenceError(name, { ref: ref.path }).at(
              'unknown_reference',
              ref.location!,
              entity.name,
              path
            )
          );
        }
      });
    }
  }
  return errors;
};

export const bindIds = (components: ComponentData, ids: Map<string, number>) =>
  walk(components, ref => ids.get(ref.path.slice(1))) as ComponentData;
