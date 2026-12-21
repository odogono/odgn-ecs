import { StoreError } from '../store';
import type {
  CDef,
  CDefColumnInfo,
  CDefColumnType,
  Components
} from '../types';
import type { World } from '../world';

/** A column's default: a scalar, or an array or object */
type DefaultValue = NonNullable<CDefColumnInfo['default']>;

const cloneDefault = <T>(value: T): T =>
  value !== null && typeof value === 'object' ? structuredClone(value) : value;

/**
 * Applies declared default values from a Component Definition to `data`.
 * Omitted or `undefined` properties take their declared default; explicit
 * `null` bypasses the default. Properties without a declared default are not
 * filled with type-zero values, and unknown keys are preserved.
 */
export const applyDefaults = <T>(schema: CDef, data: Partial<T>): T => {
  const merged: Record<string, unknown> = { ...getDefaults(schema) };
  for (const [key, value] of Object.entries(data as Record<string, unknown>)) {
    if (value !== undefined) {
      merged[key] = value;
    }
  }
  return merged as T;
};

/**
 * Validates and prepares component data against the World's Component
 * Definition, following the Store's rules:
 * - Unknown components throw `StoreError('unknown_component')`.
 * - Unknown properties throw `StoreError('unknown_property')`.
 * - Omitted properties take their declared default, or `null`.
 * - Explicit `null` bypasses any declared default.
 * - Required properties with no value and no default throw
 *   `StoreError('missing_value')`.
 */
export const prepareComponentData = <
  T extends Components,
  D extends Record<string, unknown>
>(
  world: World<T>,
  componentName: string,
  data: D
): D => {
  const def = world.defs.get(componentName);
  if (!def) {
    throw new StoreError(
      'unknown_component',
      `Unknown component '${componentName}'.`
    );
  }
  if (typeof data !== 'object' || data === null || Array.isArray(data)) {
    throw new StoreError(
      'invalid_value',
      `Component '${def.name}' data must be a map.`
    );
  }

  const record = data as Record<string, unknown>;
  const known = new Set(def.component.columns.map(col => col.name));
  for (const key of Object.keys(record)) {
    if (!known.has(key)) {
      throw new StoreError(
        'unknown_property',
        `Component '${def.name}' has no property '${key}'.`
      );
    }
  }

  const out: Record<string, unknown> = {};
  for (let i = 0; i < def.schema.columns.length; i++) {
    const col = def.schema.columns[i]!;
    const storeCol = def.component.columns[i]!;
    let value: unknown;
    if (Object.hasOwn(record, col.name) && record[col.name] !== undefined) {
      value = record[col.name];
    } else if (col.default !== undefined && col.default !== null) {
      value = getDefaultForObject(col);
    } else {
      value = null;
    }

    if (value === null && !storeCol.optional) {
      throw new StoreError(
        'missing_value',
        `Component '${def.name}' needs a value for '${col.name}'.`
      );
    }
    out[col.name] = value;
  }

  return out as D;
};

/**
 * Applies declared defaults and checks component data against the World's
 * Component Definition using the Store's rules.
 */
export const applyComponentDefaults = <
  T extends Components,
  D extends Record<string, unknown>
>(
  world: World<T>,
  componentName: string,
  data: D
): D => prepareComponentData(world, componentName, data);

/**
 * Returns only the declared default values for a Component Definition.
 * Columns without an explicit `default` are omitted.
 */
export const getDefaults = (def: CDef) =>
  def.columns.reduce(
    (acc, column) => {
      if (column.default !== undefined && column.default !== null) {
        acc[column.name] = getDefaultForObject(column);
      }
      return acc;
    },
    {} as Record<string, DefaultValue>
  );

export const getDefaultForObject = (column: CDefColumnInfo): DefaultValue => {
  if (column.default !== undefined && column.default !== null) {
    if (typeof column.default === 'string') {
      if (column.default === 'current_timestamp') {
        return column.type === 'datetime'
          ? new Date()
          : new Date().toISOString();
      }
      if (column.default === 'current_date') {
        return new Date().toISOString().slice(0, 10);
      }
      if (column.default === 'current_time') {
        return new Date().toISOString().slice(11, 23);
      }
    }
    return cloneDefault(column.default);
  }
  return getDefault(column.type, true);
};

export const getDefault = (
  type: CDefColumnType,
  forObject: boolean = false
) => {
  switch (type) {
    case 'array':
      return [];
    case 'enum':
      return '';
    case 'string':
    case 'email':
      return '';
    case 'int':
      return 0;
    case 'float':
      return 0.0;
    case 'boolean':
      return false;
    case 'datetime':
      return forObject ? new Date() : 'current_timestamp';
    case 'date':
      return forObject ? new Date().toISOString().slice(0, 10) : 'current_date';
    case 'time':
      return forObject
        ? new Date().toISOString().slice(11, 23)
        : 'current_time';
    case 'timestamp':
      return forObject ? new Date().toISOString() : 'current_timestamp';
    case 'uuid':
      return crypto.randomUUID();
    default:
      return '';
  }
};
