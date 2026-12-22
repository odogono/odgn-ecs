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

const findColumn = <T extends Pick<CDefColumnInfo, 'name' | 'optional'>>(
  componentName: string,
  columns: readonly T[],
  prop: string
): T => {
  const col = columns.find(c => c.name === prop);
  if (!col) {
    throw new StoreError(
      'unknown_property',
      `Component '${componentName}' has no property '${prop}'.`
    );
  }
  return col;
};

/**
 * Validates one property write against a Component Definition's columns:
 * - Unknown properties throw `StoreError('unknown_property')`.
 * - Required properties (`optional === false`) set to `null` or `undefined`
 *   throw `StoreError('missing_value')`.
 * - `undefined` on an optional property normalises to `null`.
 */
export const validateComponentProperty = (
  componentName: string,
  columns: readonly Pick<CDefColumnInfo, 'name' | 'optional'>[],
  prop: string,
  value: unknown
): unknown => {
  const col = findColumn(componentName, columns, prop);
  const next = value === undefined ? null : value;
  if (next === null && col.optional === false) {
    throw new StoreError(
      'missing_value',
      `Component '${componentName}' needs a value for '${col.name}'.`
    );
  }
  return next;
};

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
 * Validates and prepares component data against a Component Definition,
 * following the Store's rules:
 * - Non-map data throws `StoreError('invalid_value')`.
 * - Unknown properties throw `StoreError('unknown_property')`.
 * - Omitted or `undefined` properties take their declared default, or `null`.
 * - Explicit `null` bypasses any declared default.
 * - Required properties (`optional === false`) that are omitted with no
 *   default, or explicitly set to `null`, throw `StoreError('missing_value')`.
 */
export const prepareComponent = <D extends Record<string, unknown>>(
  def: CDef,
  data: D
): D => {
  if (typeof data !== 'object' || data === null || Array.isArray(data)) {
    throw new StoreError(
      'invalid_value',
      `Component '${def.id}' data must be a map.`
    );
  }

  const record = data as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    findColumn(def.id, def.columns, key);
  }

  const out: Record<string, unknown> = {};
  for (const col of def.columns) {
    let value: unknown;
    if (Object.hasOwn(record, col.name) && record[col.name] !== undefined) {
      value = record[col.name];
    } else if (col.default !== undefined && col.default !== null) {
      value = resolveDefault(col);
    } else {
      value = null;
    }
    out[col.name] = validateComponentProperty(
      def.id,
      def.columns,
      col.name,
      value
    );
  }

  return out as D;
};

/**
 * Applies declared defaults and validates component data against the World's
 * Component Definition using the Store's rules. Throws `StoreError` with
 * `unknown_component`, `invalid_value`, `unknown_property`, or `missing_value`.
 */
export const applyComponentDefaults = <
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
  return prepareComponent(def.schema, data);
};

/**
 * Returns only the declared default values for a Component Definition.
 * Columns without an explicit `default` are omitted.
 */
export const getDefaults = (def: CDef) =>
  def.columns.reduce(
    (acc, column) => {
      if (column.default !== undefined && column.default !== null) {
        acc[column.name] = resolveDefault(column);
      }
      return acc;
    },
    {} as Record<string, DefaultValue>
  );

const resolveDefault = (column: CDefColumnInfo): DefaultValue => {
  const declared = column.default!;
  if (typeof declared === 'string') {
    if (declared === 'current_timestamp') {
      return column.type === 'datetime' ? new Date() : new Date().toISOString();
    }
    if (declared === 'current_date') {
      return new Date().toISOString().slice(0, 10);
    }
    if (declared === 'current_time') {
      return new Date().toISOString().slice(11, 23);
    }
  }
  return cloneDefault(declared);
};

/** Default sentinel/value used when `.default()` is called with no argument */
export const getDefault = (type: CDefColumnType) => {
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
    case 'timestamp':
      return 'current_timestamp';
    case 'date':
      return 'current_date';
    case 'time':
      return 'current_time';
    case 'uuid':
      return crypto.randomUUID();
    default:
      return '';
  }
};
