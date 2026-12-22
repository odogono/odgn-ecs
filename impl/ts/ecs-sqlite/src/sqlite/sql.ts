/**
 * How the SQLite backend lays out a World (spec/storage.md): a table
 * `c_<name>` per Component Definition, one typed column per property and
 * one row per entity, with foreign keys and triggers for References and
 * temporary triggers for Change sets.
 */
import { isSafeJson, scalarKind } from '@odgn/ecs/experimental/store';
import {
  StoreError,
  defaultValue,
  normalise,
  type Column,
  type ColumnType,
  type Component,
  type OnDelete
} from '@odgn/ecs/store';

/** Quotes an identifier */
export const ident = (name: string) => `"${name.replaceAll('"', '""')}"`;

export const tableName = (c: Component | string) =>
  `c_${typeof c === 'string' ? c : c.name}`;

const sqlType = (type: ColumnType) =>
  type === 'int' || type === 'eid' || type === 'boolean'
    ? 'INTEGER'
    : type === 'float'
      ? 'REAL'
      : 'TEXT';

const SQL_ACTION: Record<OnDelete, string> = {
  cascade: 'CASCADE',
  nullify: 'SET NULL',
  restrict: 'RESTRICT'
};

export const sqlColumn = (col: Column) =>
  `${ident(col.name)} ${sqlType(col.type)}${col.caseInsensitive ? ' COLLATE NOCASE' : ''}`;

export const createSql = (c: Component, table = tableName(c)) => {
  const cols = c.columns.map(
    col =>
      sqlColumn(col) +
      (col.unique ? ' UNIQUE' : '') +
      (col.type === 'eid'
        ? ` REFERENCES entities(eid) ON DELETE ${SQL_ACTION[col.onDelete]}`
        : '')
  );
  return `CREATE TABLE ${ident(table)} (${[
    'eid INTEGER PRIMARY KEY REFERENCES entities(eid) ON DELETE CASCADE',
    ...cols
  ].join(', ')})`;
};

/** The foreign keys the table should have, as `PRAGMA foreign_key_list` gives them */
export const foreignKeys = (c: Component): Set<string> =>
  new Set([
    'eid CASCADE',
    ...c.columns
      .filter(col => col.type === 'eid')
      .map(col => `${col.name} ${SQL_ACTION[col.onDelete]}`)
  ]);

const cascadeTrigger = (table: string, col: string) =>
  ident(`t_${table}_${col}`);

/**
 * Triggers that delete an entity holding a `cascade` Reference to one being
 * deleted, and drop those of any other column in `c`, so it can run on every
 * definition. Store `deleteEntity` removes cascaded holders itself; the
 * trigger stays for raw SQL deletes. Columns removed by a redefinition are
 * no longer in `c`, so `dropCascadeSql(previous)` drops `previous`'s cascade
 * triggers beforehand.
 */
export const cascadeSql = (c: Component) => {
  const table = tableName(c);
  return c.columns
    .map(col => {
      const trigger = cascadeTrigger(table, col.name);
      return col.type === 'eid' && col.onDelete === 'cascade'
        ? `CREATE TRIGGER IF NOT EXISTS ${trigger} BEFORE DELETE ON entities BEGIN ` +
            `DELETE FROM entities WHERE eid IN ` +
            `(SELECT eid FROM ${ident(table)} WHERE ${ident(col.name)} = OLD.eid); END;`
        : `DROP TRIGGER IF EXISTS ${trigger};`;
    })
    .join(' ');
};

/**
 * Drops every `cascade` trigger belonging to `c` before a redefinition alters
 * or rebuilds its table, including columns the new definition drops.
 */
export const dropCascadeSql = (c: Component) => {
  const table = tableName(c);
  return c.columns
    .filter(col => col.type === 'eid' && col.onDelete === 'cascade')
    .map(col => `DROP TRIGGER IF EXISTS ${cascadeTrigger(table, col.name)};`)
    .join(' ');
};

const changeTrigger = (c: Component, op: string) =>
  ident(`ecs_changes_${tableName(c)}_${op}`);

/**
 * Temporary triggers, on this connection only, that note in
 * `temp.ecs_changes` each entity whose component is added, changed or
 * removed, and whether it had the component before (see `takeChanges`).
 * Nothing is written to the World file.
 */
export const changeSql = (c: Component) => {
  const table = ident(tableName(c));
  const name = `'${c.name.replaceAll("'", "''")}'`;
  // The check for an entity already noted is the trigger's WHEN, not a WHERE
  // in its body: a trigger whose WHEN fails costs far less than one whose
  // body runs and inserts nothing, and most writes are to an entity already
  // noted. Not INSERT OR IGNORE: an outer statement's conflict policy
  // overrides it.
  const fresh = (eid: string) =>
    `NOT EXISTS (SELECT 1 FROM ecs_changes WHERE name = ${name} AND eid = ${eid})`;
  const note = (eid: string, existed: number) =>
    `BEGIN INSERT INTO ecs_changes (name, eid, existed) VALUES (${name}, ${eid}, ${existed}); END;`;
  const differs = c.columns
    .map(col => `OLD.${ident(col.name)} IS NOT NEW.${ident(col.name)}`)
    .join(' OR ');
  return (
    `CREATE TEMP TRIGGER IF NOT EXISTS ${changeTrigger(c, 'i')} AFTER INSERT ON main.${table} ` +
    `WHEN ${fresh('NEW.eid')} ${note('NEW.eid', 0)} ` +
    `CREATE TEMP TRIGGER IF NOT EXISTS ${changeTrigger(c, 'd')} AFTER DELETE ON main.${table} ` +
    `WHEN ${fresh('OLD.eid')} ${note('OLD.eid', 1)}` +
    (differs === ''
      ? ''
      : ` CREATE TEMP TRIGGER IF NOT EXISTS ${changeTrigger(c, 'u')} AFTER UPDATE ON main.${table} ` +
        `WHEN (${differs}) AND ${fresh('OLD.eid')} ${note('OLD.eid', 1)}`)
  );
};

/** Drops the triggers of `changeSql`, so the table can change */
export const dropChangeSql = (c: Component) =>
  ['i', 'u', 'd']
    .map(op => `DROP TRIGGER IF EXISTS temp.${changeTrigger(c, op)};`)
    .join(' ');

const indexed = (col: Column) =>
  col.unique ? false : col.type === 'eid' ? true : col.index;

/** Gives each indexed column an index, and drops the index of any other */
export const indexSql = (c: Component) => {
  const table = tableName(c);
  return c.columns
    .map(col => {
      const index = ident(`i_${table}_${col.name}`);
      return indexed(col)
        ? `CREATE INDEX IF NOT EXISTS ${index} ON ${ident(table)} (${ident(col.name)});`
        : `DROP INDEX IF EXISTS ${index};`;
    })
    .join(' ');
};

/** A checked value as SQLite stores it: booleans as 1 or 0, JSON as text */
export const toStored = (col: Column, v: unknown): unknown =>
  v === null || v === undefined
    ? null
    : col.type === 'boolean'
      ? v
        ? 1
        : 0
      : col.type === 'json' || col.type === 'array'
        ? JSON.stringify(v)
        : v;

/** A column's default, as SQLite stores it */
export const storedDefault = (c: Component, col: Column) =>
  toStored(col, defaultValue(c, col));

/**
 * The component's values for `data`, in column order, as SQLite stores
 * them: `normalise`, then `toStored`.
 */
export const encode = (c: Component, data: unknown): unknown[] =>
  normalise(c, data).map((v, i) => toStored(c.columns[i]!, v));

/** The kind of value a column holds, or undefined for `json` and `array` */
const columnKind = (type: ColumnType) => {
  switch (type) {
    case 'int':
    case 'eid':
    case 'float':
      return 'number';
    case 'boolean':
      return 'boolean';
    case 'json':
    case 'array':
      return undefined;
    default:
      return 'string';
  }
};

/**
 * Whether `v` is of the kind a column holds. SQLite would otherwise convert
 * or order a value of another kind instead of finding it unequal.
 */
export const isColumnKind = (col: Column, v: unknown) =>
  scalarKind(v) !== undefined && scalarKind(v) === columnKind(col.type);

/** One value of a column's kind, as it is compared in a query */
export const queryValue = (v: unknown) =>
  typeof v === 'boolean' ? Number(v) : v;

const MIN_SAFE_BIGINT = BigInt(Number.MIN_SAFE_INTEGER);
const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);

/**
 * Sentinel returned by SQL `CASE WHEN typeof(col) = 'real' ...` for `int` and
 * `eid` columns: JavaScript represents `2.0` and `2` identically as `number`,
 * so SQL must report SQLite's `REAL` storage class explicitly.
 */
export const REAL_IN_INT_SENTINEL = 'real';

const invalidRead = (component: string, column: string, detail: string) =>
  new StoreError(
    'invalid_value',
    `Component '${component}' '${column}' ${detail}`
  );

export const decodeValue = (
  type: ColumnType,
  v: unknown,
  component: string,
  column: string
) => {
  if (v === null || v === undefined) {
    return null;
  }
  if (type === 'boolean') {
    return v === 1 || v === 1n;
  }
  if (type === 'int' || type === 'eid') {
    if (typeof v === 'bigint') {
      if (v < MIN_SAFE_BIGINT || v > MAX_SAFE_BIGINT) {
        throw invalidRead(
          component,
          column,
          `holds integer ${v} outside the safe range.`
        );
      }
      return Number(v);
    }
    if (typeof v === 'number' && Number.isSafeInteger(v)) {
      return v === 0 ? 0 : v;
    }
    throw invalidRead(
      component,
      column,
      v === REAL_IN_INT_SENTINEL
        ? 'holds a REAL value instead of an integer.'
        : `holds invalid integer value ${String(v)}.`
    );
  }
  if (type === 'json' || type === 'array') {
    const parsed: unknown = JSON.parse(v as string);
    if (!isSafeJson(parsed)) {
      throw invalidRead(
        component,
        column,
        'holds a JSON number outside the safe integer range.'
      );
    }
    return parsed;
  }
  return typeof v === 'bigint' ? Number(v) : v;
};

export const decode = (c: Component, values: unknown[]) =>
  Object.fromEntries(
    c.columns.map((col, i) => [
      col.name,
      decodeValue(col.type, values[i], c.name, col.name)
    ])
  ) as Record<string, unknown>;
