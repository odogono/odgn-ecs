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
  checkValue,
  validate,
  type Column,
  type ColumnType,
  type Component,
  type OnDelete
} from './component';
import { StoreError } from './error';
import { checkJsonValue } from './json';
import { compareCodePoints } from './query-eval';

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

/**
 * Validates and normalises a column's declared `default` for catalogue
 * export/parse using the Store's `checkValue` without resolving time defaults
 * (`current_timestamp`, `current_date`, `current_time`) against the clock.
 */
const checkCatalogueDefault = (
  componentName: string,
  col: Column,
  value: unknown
): unknown => {
  if (value === null || value === undefined) {
    return null;
  }
  if (col.type === 'json' || col.type === 'array') {
    // Reject non-plain objects, lone surrogates, and cycles before Store checks
    // safe-integer bounds and copies nested containers.
    checkJsonValue(value);
  }
  const checked = checkValue(componentName, { ...col, optional: true }, value);
  if (typeof checked === 'string' && !checked.isWellFormed()) {
    throw new StoreError(
      'invalid_value',
      `Component '${componentName}' '${col.name}' default must be valid UTF-8.`
    );
  }
  if (typeof checked === 'number' && checked === 0) {
    return 0;
  }
  return checked;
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

export const normaliseComponent = (input: CatalogueInput): Component => {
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

// -- Strict RFC 8259 JSON parser (rejects duplicate keys, overflow, surrogates)

const JSON_NUMBER_RE = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[Ee][+-]?\d+)?/;

export const parseStrictJson = (
  text: string,
  label = 'Component catalogue'
): unknown => {
  const failFormat: (detail: string) => never = detail => {
    throw new StoreError(
      'invalid_format',
      `${label} is not valid JSON: ${detail}`
    );
  };
  if (!text.isWellFormed()) {
    failFormat('input contains unpaired UTF-16 surrogates.');
  }
  let pos = 0;
  const len = text.length;

  const skipWs = () => {
    while (pos < len) {
      const ch = text.charCodeAt(pos);
      if (ch === 0x20 || ch === 0x09 || ch === 0x0a || ch === 0x0d) {
        pos++;
      } else {
        break;
      }
    }
  };

  const readHex4 = (): number => {
    if (pos + 4 > len) {
      failFormat('unterminated unicode escape.');
    }
    const hex = text.slice(pos, pos + 4);
    if (!/^[\dA-Fa-f]{4}$/.test(hex)) {
      failFormat(String.raw`invalid unicode escape '\u${hex}'.`);
    }
    pos += 4;
    return Number.parseInt(hex, 16);
  };

  const parseString = (): string => {
    pos++; // consume opening '"'
    let out = '';
    while (pos < len) {
      const code = text.charCodeAt(pos);
      if (code === 0x22) {
        pos++;
        return out;
      }
      if (code < 0x20) {
        failFormat('unescaped control character in string.');
      }
      if (code === 0x5c) {
        pos++;
        if (pos >= len) {
          failFormat('unterminated escape sequence.');
        }
        const esc = text[pos++];
        switch (esc) {
          case '"':
            out += '"';
            break;
          case '\\':
            out += '\\';
            break;
          case '/':
            out += '/';
            break;
          case 'b':
            out += '\b';
            break;
          case 'f':
            out += '\f';
            break;
          case 'n':
            out += '\n';
            break;
          case 'r':
            out += '\r';
            break;
          case 't':
            out += '\t';
            break;
          case 'u': {
            const unit = readHex4();
            if (unit >= 0xd8_00 && unit <= 0xdb_ff) {
              if (text[pos] !== '\\' || text[pos + 1] !== 'u') {
                failFormat('unpaired high surrogate escape.');
              }
              pos += 2;
              const low = readHex4();
              if (low < 0xdc_00 || low > 0xdf_ff) {
                failFormat('invalid low surrogate escape.');
              }
              out += String.fromCharCode(unit, low);
            } else if (unit >= 0xdc_00 && unit <= 0xdf_ff) {
              failFormat('unpaired low surrogate escape.');
            } else {
              out += String.fromCharCode(unit);
            }
            break;
          }
          default:
            failFormat(`invalid escape '\\${esc}'.`);
        }
      } else {
        out += text[pos++];
      }
    }
    failFormat('unterminated string.');
  };

  const parseValue = (): unknown => {
    skipWs();
    if (pos >= len) {
      failFormat('unexpected end of input.');
    }
    const ch = text[pos];
    if (ch === '"') {
      return parseString();
    }
    if (ch === '{') {
      return parseObject();
    }
    if (ch === '[') {
      return parseArray();
    }
    if (ch === 't') {
      if (text.startsWith('true', pos)) {
        pos += 4;
        return true;
      }
      failFormat('unexpected token.');
    }
    if (ch === 'f') {
      if (text.startsWith('false', pos)) {
        pos += 5;
        return false;
      }
      failFormat('unexpected token.');
    }
    if (ch === 'n') {
      if (text.startsWith('null', pos)) {
        pos += 4;
        return null;
      }
      failFormat('unexpected token.');
    }
    const match = JSON_NUMBER_RE.exec(text.slice(pos));
    if (!match) {
      failFormat(`unexpected character '${ch}'.`);
    }
    pos += match[0].length;
    const num = Number(match[0]);
    if (!Number.isFinite(num)) {
      failFormat(`number '${match[0]}' overflows IEEE 754 double.`);
    }
    return num === 0 ? 0 : num;
  };

  const parseArray = (): unknown[] => {
    pos++; // consume '['
    skipWs();
    const items: unknown[] = [];
    if (text[pos] === ']') {
      pos++;
      return items;
    }
    for (;;) {
      items.push(parseValue());
      skipWs();
      if (text[pos] === ']') {
        pos++;
        return items;
      }
      if (text[pos] !== ',') {
        failFormat("expected ',' or ']' in array.");
      }
      pos++;
    }
  };

  const parseObject = (): Record<string, unknown> => {
    pos++; // consume '{'
    skipWs();
    const entries: [string, unknown][] = [];
    const seen = new Set<string>();
    if (text[pos] === '}') {
      pos++;
      return {};
    }
    for (;;) {
      skipWs();
      if (text[pos] !== '"') {
        failFormat('expected string key in object.');
      }
      const key = parseString();
      if (seen.has(key)) {
        failFormat(`duplicate object key '${key}'.`);
      }
      seen.add(key);
      skipWs();
      if (text[pos] !== ':') {
        failFormat("expected ':' after object key.");
      }
      pos++;
      entries.push([key, parseValue()]);
      skipWs();
      if (text[pos] === '}') {
        pos++;
        return Object.fromEntries(entries);
      }
      if (text[pos] !== ',') {
        failFormat("expected ',' or '}' in object.");
      }
      pos++;
    }
  };

  const root = parseValue();
  skipWs();
  if (pos !== len) {
    failFormat('unexpected trailing characters.');
  }
  return root;
};

// -- Canonical JSON formatting ------------------------------------------------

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
  const parsed = parseStrictJson(json);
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
