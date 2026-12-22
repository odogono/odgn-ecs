/**
 * Component catalogue export and parsing (spec/store.md#component-catalogue).
 *
 * Writes Component Definitions in a canonical JSON layout that produces
 * identical UTF-8 bytes in TypeScript and Elixir so Hosts can commit a
 * catalogue file and compare it as text in their own tests.
 */
import type { CDef } from '../types';
import { cdefToComponent } from './cdef';
import {
  validate,
  type Column,
  type ColumnType,
  type Component,
  type OnDelete
} from './component';
import { StoreError } from './error';
import { INVALID_SAFE_JSON, checkJsonValue, snapshotSafeJson } from './json';

export const CATALOGUE_VERSION = 1;

export type CatalogueInput = Component | CDef;

export type ComponentCatalogue = {
  components: Component[];
  version: number;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isCDef = (value: CatalogueInput): value is CDef =>
  'id' in value && typeof value.id === 'string' && !('name' in value);

/** Compares two strings by Unicode code point (identical to UTF-8 byte order). */
const compareCodePoints = (a: string, b: string): number => {
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    const ca = a.codePointAt(i)!;
    const cb = b.codePointAt(j)!;
    if (ca !== cb) {
      return ca < cb ? -1 : 1;
    }
    i += ca > 0xff_ff ? 2 : 1;
    j += cb > 0xff_ff ? 2 : 1;
  }
  return a.length - b.length;
};

const describe = (v: unknown): string => {
  try {
    return JSON.stringify(v) ?? String(v);
  } catch {
    return String(v);
  }
};

/**
 * Validates and normalises a column's declared `default` for catalogue
 * export/parse without resolving time defaults (`current_timestamp`,
 * `current_date`, `current_time`) against the wall clock.
 */
const checkCatalogueDefault = (
  componentName: string,
  col: Column,
  value: unknown
): unknown => {
  if (value === null || value === undefined) {
    return null;
  }
  const bad = () =>
    new StoreError(
      'invalid_value',
      `Component '${componentName}' '${col.name}' default must be ${col.type}, not ${describe(value)}.`
    );

  switch (col.type) {
    case 'int':
    case 'eid':
      if (typeof value === 'number' && Number.isSafeInteger(value)) {
        return value === 0 ? 0 : value;
      }
      throw bad();
    case 'float':
      if (typeof value === 'number' && Number.isFinite(value)) {
        return value === 0 ? 0 : value;
      }
      throw bad();
    case 'boolean':
      if (typeof value === 'boolean') {
        return value;
      }
      throw bad();
    case 'json': {
      checkJsonValue(value);
      const checked = snapshotSafeJson(value);
      if (checked === INVALID_SAFE_JSON) {
        throw bad();
      }
      return checked;
    }
    case 'array': {
      if (!Array.isArray(value)) {
        throw bad();
      }
      checkJsonValue(value);
      const checked = snapshotSafeJson(value);
      if (checked === INVALID_SAFE_JSON) {
        throw bad();
      }
      return checked;
    }
    default:
      if (typeof value === 'string' && value.isWellFormed()) {
        return value;
      }
      throw bad();
  }
};

const requireBoolean = (
  value: unknown,
  label: string,
  defaultValue?: boolean
): boolean => {
  if (value === undefined && defaultValue !== undefined) {
    return defaultValue;
  }
  if (typeof value !== 'boolean') {
    throw new StoreError('invalid_component', `${label} must be a boolean.`);
  }
  return value;
};

const normaliseComponent = (input: CatalogueInput): Component => {
  if (!isRecord(input)) {
    throw new StoreError(
      'invalid_component',
      'Component definition must be an object.'
    );
  }
  const raw = isCDef(input) ? cdefToComponent(input) : input;
  if (typeof raw.name !== 'string') {
    throw new StoreError(
      'invalid_component',
      'Component definition name must be a string.'
    );
  }
  if (!Array.isArray(raw.columns)) {
    throw new StoreError(
      'invalid_component',
      `Component '${raw.name}' columns must be a list.`
    );
  }
  const playState = requireBoolean(
    raw.playState,
    `Component '${raw.name}' play_state`
  );
  const buildable = requireBoolean(
    raw.buildable,
    `Component '${raw.name}' buildable`
  );

  const columns: Column[] = raw.columns.map(col => {
    if (!isRecord(col)) {
      throw new StoreError(
        'invalid_component',
        `Component '${raw.name}' column must be an object.`
      );
    }
    if (typeof col.name !== 'string') {
      throw new StoreError(
        'invalid_component',
        `Component '${raw.name}' column name must be a string.`
      );
    }
    if (typeof col.type !== 'string') {
      throw new StoreError(
        'invalid_component',
        `Component '${raw.name}' column '${col.name}' type must be a string.`
      );
    }
    if (typeof col.onDelete !== 'string') {
      throw new StoreError(
        'invalid_component',
        `Component '${raw.name}' column '${col.name}' on_delete must be a string.`
      );
    }
    return {
      caseInsensitive: requireBoolean(
        col.caseInsensitive,
        `Component '${raw.name}' column '${col.name}' case_insensitive`
      ),
      default: col.default ?? null,
      index: requireBoolean(
        col.index,
        `Component '${raw.name}' column '${col.name}' index`
      ),
      name: col.name,
      onDelete: col.onDelete as OnDelete,
      optional: requireBoolean(
        col.optional,
        `Component '${raw.name}' column '${col.name}' optional`
      ),
      type: col.type as ColumnType,
      unique: requireBoolean(
        col.unique,
        `Component '${raw.name}' column '${col.name}' unique`
      )
    };
  });

  const comp: Component = {
    buildable,
    columns,
    name: raw.name,
    playState
  };
  validate(comp);
  for (const col of comp.columns) {
    col.default = checkCatalogueDefault(comp.name, col, col.default);
  }
  return comp;
};

/**
 * Formats an arbitrary validated JSON value with 2-space indentation and
 * UTF-8 / code-point sorted object keys, matching `OdgnEcs.Catalogue`.
 */
const formatValue = (value: unknown, depth: number): string => {
  if (value === null) {
    return 'null';
  }
  if (typeof value === 'boolean') {
    return value ? 'true' : 'false';
  }
  if (typeof value === 'number') {
    return value === 0 ? '0' : JSON.stringify(value);
  }
  if (typeof value === 'string') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    if (value.length === 0) {
      return '[]';
    }
    const pad = '  '.repeat(depth + 1);
    const closePad = '  '.repeat(depth);
    return `[\n${value.map(item => `${pad}${formatValue(item, depth + 1)}`).join(',\n')}\n${closePad}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>).sort(
    ([a], [b]) => compareCodePoints(a, b)
  );
  if (entries.length === 0) {
    return '{}';
  }
  const pad = '  '.repeat(depth + 1);
  const closePad = '  '.repeat(depth);
  return `{\n${entries
    .map(([k, v]) => `${pad}${JSON.stringify(k)}: ${formatValue(v, depth + 1)}`)
    .join(',\n')}\n${closePad}}`;
};

const formatOrderedObject = (
  entries: readonly (readonly [string, string])[],
  depth: number
): string => {
  if (entries.length === 0) {
    return '{}';
  }
  const pad = '  '.repeat(depth + 1);
  const closePad = '  '.repeat(depth);
  return `{\n${entries
    .map(([k, encoded]) => `${pad}${JSON.stringify(k)}: ${encoded}`)
    .join(',\n')}\n${closePad}}`;
};

const formatColumn = (col: Column, depth: number): string =>
  formatOrderedObject(
    [
      ['name', JSON.stringify(col.name)],
      ['type', JSON.stringify(col.type)],
      ['optional', col.optional ? 'true' : 'false'],
      ['unique', col.unique ? 'true' : 'false'],
      ['default', formatValue(col.default, depth + 1)],
      ['index', col.index ? 'true' : 'false'],
      ['case_insensitive', col.caseInsensitive ? 'true' : 'false'],
      ['on_delete', JSON.stringify(col.onDelete)]
    ],
    depth
  );

const formatComponent = (comp: Component, depth: number): string => {
  const columnsJson =
    comp.columns.length === 0
      ? '[]'
      : `[\n${comp.columns
          .map(
            col => `${'  '.repeat(depth + 2)}${formatColumn(col, depth + 2)}`
          )
          .join(',\n')}\n${'  '.repeat(depth + 1)}]`;

  return formatOrderedObject(
    [
      ['name', JSON.stringify(comp.name)],
      ['play_state', comp.playState ? 'true' : 'false'],
      ['buildable', comp.buildable ? 'true' : 'false'],
      ['columns', columnsJson]
    ],
    depth
  );
};

/**
 * Exports Component Definitions (`Component` or `CDef`) to canonical,
 * pretty-printed Component catalogue JSON (`CATALOGUE_VERSION = 1`).
 */
export const exportCatalogue = (
  definitions: Iterable<CatalogueInput>
): string => {
  const components: Component[] = [];
  const seen = new Set<string>();
  for (const def of definitions) {
    const comp = normaliseComponent(def);
    if (seen.has(comp.name)) {
      throw new StoreError(
        'invalid_component',
        `Catalogue defines component '${comp.name}' more than once.`
      );
    }
    seen.add(comp.name);
    components.push(comp);
  }
  components.sort((a, b) => compareCodePoints(a.name, b.name));

  const componentsJson =
    components.length === 0
      ? '[]'
      : `[\n${components
          .map(comp => `    ${formatComponent(comp, 2)}`)
          .join(',\n')}\n  ]`;

  return `${formatOrderedObject(
    [
      ['version', String(CATALOGUE_VERSION)],
      ['components', componentsJson]
    ],
    0
  )}\n`;
};

/**
 * Parses and validates a Component catalogue JSON string into
 * `{ version, components }` (spec/store.md#component-catalogue).
 */
export const parseCatalogue = (json: string): ComponentCatalogue => {
  if (typeof json !== 'string') {
    throw new StoreError(
      'invalid_format',
      'Component catalogue input must be a JSON string.'
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch (error) {
    throw new StoreError(
      'invalid_format',
      `Component catalogue is not valid JSON: ${error instanceof Error ? error.message : String(error)}`
    );
  }
  if (!isRecord(parsed)) {
    throw new StoreError(
      'invalid_format',
      'Component catalogue root must be a JSON object.'
    );
  }
  const version = parsed.version;
  if (
    typeof version !== 'number' ||
    !Number.isSafeInteger(version) ||
    version < 1
  ) {
    throw new StoreError(
      'invalid_format',
      'Component catalogue requires a positive integer "version".'
    );
  }
  if (version > CATALOGUE_VERSION) {
    throw new StoreError(
      'newer_format',
      `Component catalogue version ${version} is newer than supported version ${CATALOGUE_VERSION}.`
    );
  }
  if (!Array.isArray(parsed.components)) {
    throw new StoreError(
      'invalid_format',
      'Component catalogue requires a "components" array.'
    );
  }

  const components: Component[] = [];
  const seen = new Set<string>();

  for (const rawComp of parsed.components) {
    if (!isRecord(rawComp)) {
      throw new StoreError(
        'invalid_component',
        'Each catalogue component must be a JSON object.'
      );
    }
    if (typeof rawComp.name !== 'string') {
      throw new StoreError(
        'invalid_component',
        'Catalogue component "name" must be a string.'
      );
    }
    if (!Array.isArray(rawComp.columns)) {
      throw new StoreError(
        'invalid_component',
        `Catalogue component '${rawComp.name}' requires a "columns" array.`
      );
    }
    const playState = requireBoolean(
      rawComp.play_state,
      `Catalogue component '${rawComp.name}' "play_state"`,
      false
    );
    const buildable = requireBoolean(
      rawComp.buildable,
      `Catalogue component '${rawComp.name}' "buildable"`,
      false
    );

    const columns: Column[] = rawComp.columns.map(rawCol => {
      if (!isRecord(rawCol)) {
        throw new StoreError(
          'invalid_component',
          `Catalogue component '${rawComp.name}' column must be a JSON object.`
        );
      }
      if (typeof rawCol.name !== 'string') {
        throw new StoreError(
          'invalid_component',
          `Catalogue component '${rawComp.name}' column "name" must be a string.`
        );
      }
      if (typeof rawCol.type !== 'string') {
        throw new StoreError(
          'invalid_component',
          `Catalogue component '${rawComp.name}' column '${rawCol.name}' "type" must be a string.`
        );
      }
      const onDeleteRaw =
        rawCol.on_delete === undefined ? 'restrict' : rawCol.on_delete;
      if (typeof onDeleteRaw !== 'string') {
        throw new StoreError(
          'invalid_component',
          `Catalogue component '${rawComp.name}' column '${rawCol.name}' "on_delete" must be a string.`
        );
      }
      return {
        caseInsensitive: requireBoolean(
          rawCol.case_insensitive,
          `Catalogue component '${rawComp.name}' column '${rawCol.name}' "case_insensitive"`,
          false
        ),
        default: rawCol.default === undefined ? null : rawCol.default,
        index: requireBoolean(
          rawCol.index,
          `Catalogue component '${rawComp.name}' column '${rawCol.name}' "index"`,
          false
        ),
        name: rawCol.name,
        onDelete: onDeleteRaw as OnDelete,
        optional: requireBoolean(
          rawCol.optional,
          `Catalogue component '${rawComp.name}' column '${rawCol.name}' "optional"`,
          true
        ),
        type: rawCol.type as ColumnType,
        unique: requireBoolean(
          rawCol.unique,
          `Catalogue component '${rawComp.name}' column '${rawCol.name}' "unique"`,
          false
        )
      };
    });

    const comp: Component = {
      buildable,
      columns,
      name: rawComp.name,
      playState
    };
    validate(comp);
    if (seen.has(comp.name)) {
      throw new StoreError(
        'invalid_component',
        `Catalogue defines component '${comp.name}' more than once.`
      );
    }
    seen.add(comp.name);
    for (const col of comp.columns) {
      col.default = checkCatalogueDefault(comp.name, col, col.default);
    }
    components.push(comp);
  }

  return { components, version };
};
