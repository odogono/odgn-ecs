import { StoreError } from '../store';
import type { CDef } from '../types';
import { applyDefaults } from './defaults';
import type { InferComponentType } from './types';

export const createComponent = <T extends CDef>(
  def: T,
  data: Partial<InferComponentType<T>> = {}
): InferComponentType<T> => {
  const known = new Set(def.columns.map(col => col.name));
  for (const key of Object.keys(data as Record<string, unknown>)) {
    if (!known.has(key)) {
      throw new StoreError(
        'unknown_property',
        `Component '${def.id}' has no property '${key}'.`
      );
    }
  }

  const result = applyDefaults(def, data) as Record<string, unknown>;

  for (const column of def.columns) {
    if (column.optional === false) {
      const value = result[column.name];
      if (value === undefined || value === null) {
        throw new StoreError(
          'missing_value',
          `Component '${def.id}' needs a value for '${column.name}'.`
        );
      }
    }
  }

  return result as InferComponentType<T>;
};
