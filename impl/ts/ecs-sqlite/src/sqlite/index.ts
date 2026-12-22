/**
 * The SQLite storage backend: a World as one SQLite database, in the layout
 * `spec/storage.md` gives, which `odgn_ecs` also reads and writes (ADR
 * 0019). It carries out the Store's operations with foreign keys, triggers
 * and SQL, and offers raw SQL as a capability of its own.
 */
import {
  entityAllocation,
  matchesCondition,
  parseStoredWorldTime,
  type ChangeNote,
  type HostGetResult,
  type HostKey,
  type HostKeyType,
  type HostScanOptions,
  type PruneReceiptsOptions,
  type ScriptOwner,
  type StoreBackend,
  type StoreCondition,
  type StoreEdlBackend,
  type StoreEngineBackend,
  type StoreHostBackend,
  type StoreQuery,
  type StoredReceipt,
  type StoredTimer,
  type StoredWaiting
} from '@odgn/ecs/experimental/store';
import {
  StoreError,
  fromJSON,
  generateWorldId,
  normaliseWorldId,
  stableJson,
  toJSON,
  type Change,
  type Column,
  type Component,
  type Data,
  type Eid
} from '@odgn/ecs/store';

import type { Database } from '../db';
import { FORMAT_2_SCHEMA, markFormat, refuseNewer } from '../format';
import {
  REAL_IN_INT_SENTINEL,
  cascadeSql,
  changeSql,
  createSql,
  decodeValue,
  dropCascadeSql,
  dropChangeSql,
  foreignKeys,
  ident,
  indexSql,
  isColumnKind,
  queryValue,
  sqlColumn,
  storedDefault,
  tableName,
  toStored
} from './sql';

export const SCHEMA = `CREATE TABLE IF NOT EXISTS entities (eid INTEGER PRIMARY KEY);
CREATE TABLE IF NOT EXISTS ecs_components (name TEXT PRIMARY KEY, columns TEXT NOT NULL);
CREATE TEMP TABLE IF NOT EXISTS ecs_changes (
  name TEXT NOT NULL, eid INTEGER NOT NULL, existed INTEGER NOT NULL,
  PRIMARY KEY (name, eid));`;

const HOST_TABLES = [
  'ecs_host_collections',
  'ecs_host_items_int',
  'ecs_host_items_string'
];
const EDL_TABLES = [
  'edl_deleted_name',
  'edl_lineage',
  'edl_meta',
  'edl_script_owner',
  'edl_value'
];
const STANDARD_TABLES = new Set([
  ...HOST_TABLES,
  ...EDL_TABLES,
  'ecs_components',
  'ecs_engine_meta',
  'ecs_engine_receipts',
  'ecs_engine_timers',
  'ecs_engine_waiting',
  'ecs_meta',
  'ecs_systems',
  'ecs_world_meta',
  'entities'
]);

const SYSTEMS_SCHEMA =
  'CREATE TABLE IF NOT EXISTS ecs_systems (name TEXT PRIMARY KEY, last_run INTEGER NOT NULL)';

const ENGINE_SCHEMA = `CREATE TABLE IF NOT EXISTS ecs_engine_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS ecs_engine_waiting (id INTEGER PRIMARY KEY, actor INTEGER, input TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS ecs_engine_receipts (key TEXT PRIMARY KEY, world_time INTEGER NOT NULL, result TEXT);
CREATE TABLE IF NOT EXISTS ecs_engine_timers (
  id INTEGER PRIMARY KEY,
  owner INTEGER NOT NULL REFERENCES entities (eid) ON DELETE CASCADE,
  script TEXT NOT NULL,
  name TEXT NOT NULL,
  at INTEGER NOT NULL,
  message TEXT NOT NULL,
  args TEXT NOT NULL,
  UNIQUE (owner, script, name)
);
CREATE INDEX IF NOT EXISTS ecs_engine_timers_at ON ecs_engine_timers (at);`;

const TIMER_COLUMNS = 'id, owner, script, name, at, message, args';

const readTimer = (row: Record<string, unknown>): StoredTimer => ({
  args: String(row.args),
  at: Number(row.at),
  id: Number(row.id),
  message: String(row.message),
  name: String(row.name),
  owner: Number(row.owner),
  script: String(row.script)
});

const EDL_SCHEMA = `CREATE TABLE IF NOT EXISTS edl_lineage (kind TEXT NOT NULL, name TEXT NOT NULL, bases TEXT NOT NULL, PRIMARY KEY (kind, name));
CREATE TABLE IF NOT EXISTS edl_script_owner (kind TEXT NOT NULL, name TEXT NOT NULL, src TEXT NOT NULL, PRIMARY KEY (kind, name));
CREATE TABLE IF NOT EXISTS edl_deleted_name (name TEXT PRIMARY KEY, eid INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS edl_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS edl_value (eid INTEGER NOT NULL, component TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY (eid, component));
CREATE TRIGGER IF NOT EXISTS edl_definition_deleted BEFORE DELETE ON entities BEGIN INSERT OR REPLACE INTO edl_deleted_name (name, eid) SELECT name, eid FROM c_edl_definition WHERE eid = OLD.eid; END;`;

/**
 * Temp trigger that clears any stale entity-specific EDL rows when an entity
 * ID is reused, atomically with the `INSERT INTO entities` statement and
 * without altering the format 1 schema in `main.sqlite_master`.
 */
const EDL_REUSE_TRIGGER =
  'CREATE TEMP TRIGGER IF NOT EXISTS ecs_edl_reuse_cleanup AFTER INSERT ON main.entities BEGIN ' +
  "DELETE FROM main.edl_lineage WHERE kind = 'entity' AND name = CAST(NEW.eid AS TEXT); " +
  "DELETE FROM main.edl_script_owner WHERE kind = 'entity' AND name = CAST(NEW.eid AS TEXT); " +
  'DELETE FROM main.edl_value WHERE eid = NEW.eid; END;';

/** A raw SQL condition (TypeScript only), as `QueryOptions.sql` gives it */
export type RawSql = { args?: readonly unknown[]; where: string };

/** The SQLite backend, with the capabilities only it has */
export type SqliteBackend = StoreBackend & {
  /** The connection, for SQL of a caller's own */
  readonly db: Database;
  readonly name: 'sqlite';
  /** `select`, with a raw SQL condition added */
  selectSql: (
    query: StoreQuery,
    selected: readonly Component[],
    sql: RawSql | undefined
  ) => [Eid, Record<string, Data>][];
};

/** Whether the backend is SQLite's */
export const isSqlite = (backend: StoreBackend): backend is SqliteBackend =>
  backend.name === 'sqlite' && 'db' in backend;

const all = <T = Record<string, unknown>>(
  db: Database,
  sql: string,
  args?: readonly unknown[]
) =>
  (args && args.length > 0 ? db.query(sql, [...args]) : db.query(sql)) as T[];

const count = (db: Database, sql: string, args?: readonly unknown[]) =>
  Number(Object.values(all(db, sql, args)[0] ?? { n: 0 })[0]);

/** Runs `sql`, which is blank for a component with no columns */
const execAll = (db: Database, sql: string) => {
  if (sql.trim() !== '') {
    db.exec(sql);
  }
};

/** Rows per statement in `write`, before the parameter limit */
const PUT_BATCH = 256;
/** Entity IDs per `IN (…)` statement in `deleteEntity` */
const DELETE_BATCH = 500;

const forEachEidChunk = (
  eids: readonly Eid[],
  run: (chunk: readonly Eid[], placeholders: string) => void
) => {
  for (let i = 0; i < eids.length; i += DELETE_BATCH) {
    const chunk = eids.slice(i, i + DELETE_BATCH);
    const placeholders = chunk.map((_, j) => `?${j + 1}`).join(', ');
    run(chunk, placeholders);
  }
};
/** SQLite's limit on a statement's bound parameters */
const MAX_PARAMS = 32_766;
/** SQLite joins at most 64 tables in one statement */
const MAX_JOINS = 60;

/**
 * An upsert of `rows` rows of `c`. An upsert, not INSERT OR REPLACE, which
 * would delete another entity's row to satisfy a unique column.
 */
const upsertSql = (c: Component, rows: number) => {
  const cols = ['eid', ...c.columns.map(col => col.name)].map(ident);
  const row = `(${cols.map(() => '?').join(', ')})`;
  const rest = cols.slice(1);
  const updates =
    rest.length === 0
      ? 'NOTHING'
      : `UPDATE SET ${rest.map(col => `${col} = excluded.${col}`).join(', ')}`;
  return (
    `INSERT INTO ${ident(tableName(c))} (${cols.join(', ')}) ` +
    `VALUES ${Array.from({ length: rows }, () => row).join(', ')} ` +
    `ON CONFLICT(eid) DO ${updates}`
  );
};

const readDefinition = (name: string, json: string): Component => {
  try {
    return fromJSON(name, json);
  } catch (error) {
    throw new StoreError(
      'invalid_component',
      `Component '${name}' has a stored definition that can't be read: ${(error as Error).message}`
    );
  }
};

/**
 * Whether a condition is on JSON. SQLite holds it as text, in which equal
 * values can differ by key order or by how a number is written, so `plan`
 * reads the value with each row and it is compared once decoded.
 */
const isJsonCondition = ({ column }: StoreCondition) =>
  column.type === 'json' || column.type === 'array';

const sqlCondition = (
  lhs: string,
  { column: col, op, value = null }: StoreCondition
): [string, unknown[]] => {
  if (op === 'in') {
    const values = (value as unknown[]).filter(v => isColumnKind(col, v));
    return [
      `${lhs} IN (SELECT value FROM json_each(?))`,
      [JSON.stringify(values.map(queryValue))]
    ];
  }
  if (value !== null && !isColumnKind(col, value)) {
    return [op === '!=' ? '1' : '0', []];
  }
  const sqlOp = op === '==' ? 'IS' : op === '!=' ? 'IS NOT' : op;
  return [`${lhs} ${sqlOp} ?`, [queryValue(value)]];
};

/**
 * The SQL for a query, its arguments, and how to read a row. Every
 * component it requires is defined, which the Store has checked.
 */
const plan = (
  q: StoreQuery,
  selected: readonly Component[],
  raw: RawSql | undefined
) => {
  const required = [...q.with];
  const selectedNames = selected.map(c => c.name);
  const optional = [
    ...new Set([...selectedNames, ...q.orderBy.map(o => o.name)])
  ].filter(name => !required.includes(name));
  const names = [...required, ...optional];
  // Raw SQL names each component by its own name. Otherwise the aliases
  // are numbered, so no component's name can clash with `e`.
  const aliasOf = new Map(names.map((n, i) => [n, raw ? ident(n) : `t${i}`]));

  // A query with a required component starts from that component's table:
  // its rows exist only for entities that exist, so joining `entities` too
  // would cost a lookup per row and change nothing. Raw SQL may name
  // `e.eid`, so a query with it keeps `entities e`.
  const driver = raw ? undefined : required[0];
  const eid = driver ? `${aliasOf.get(driver)}.eid` : 'e.eid';
  const from = driver
    ? `${ident(tableName(driver))} ${aliasOf.get(driver)}`
    : 'entities e';
  const joins = names
    .filter(name => name !== driver)
    .map(name => {
      const kind = required.includes(name) ? 'JOIN' : 'LEFT JOIN';
      const a = aliasOf.get(name)!;
      return ` ${kind} ${ident(tableName(name))} ${a} ON ${a}.eid = ${eid}`;
    })
    .join('');

  const conds: string[] = [];
  const args: unknown[] = [];
  const jsonConds = q.where.filter(isJsonCondition);
  for (const c of q.where) {
    if (isJsonCondition(c)) {
      continue;
    }
    const [sql, a] = sqlCondition(`${aliasOf.get(c.name)}.${ident(c.prop)}`, c);
    conds.push(sql);
    args.push(...a);
  }

  let without = '';
  for (const [i, name] of q.without.entries()) {
    const a = `w${i}`;
    without += ` LEFT JOIN ${ident(tableName(name))} ${a} ON ${a}.eid = ${eid}`;
    conds.push(`${a}.eid IS NULL`);
  }

  if (raw) {
    conds.push(`(${raw.where})`);
    args.push(...(raw.args ?? []));
  }

  if (q.eids) {
    conds.push(`${eid} IN (SELECT value FROM json_each(?))`);
    args.push(JSON.stringify(q.eids));
  }

  const whereSql = conds.length === 0 ? '' : ` WHERE ${conds.join(' AND ')}`;
  const orderSql = [
    ...q.orderBy.map(
      ({ dir, name, prop }) =>
        `${aliasOf.get(name)}.${ident(prop)} ${dir === 'desc' ? 'DESC' : 'ASC'}`
    ),
    eid
  ].join(', ');

  // With JSON conditions the page is taken from the rows that meet them
  const pageInSql = jsonConds.length === 0;
  let limitSql = '';
  if (pageInSql && q.limit !== undefined) {
    limitSql = ' LIMIT ?';
    args.push(q.limit);
  }
  if (pageInSql && q.offset !== undefined) {
    limitSql = `${limitSql || ' LIMIT -1'} OFFSET ?`;
    args.push(q.offset);
  }

  const cols = selected.flatMap((c, i) => {
    const a = aliasOf.get(c.name)!;
    return [
      `${a}.eid AS p${i}`,
      ...c.columns.map((col, j) => {
        const expr = `${a}.${ident(col.name)}`;
        const value =
          col.type === 'int' || col.type === 'eid'
            ? `CASE WHEN typeof(${expr}) = 'real' THEN '${REAL_IN_INT_SENTINEL}' ELSE ${expr} END`
            : expr;
        return `${value} AS v${i}_${j}`;
      })
    ];
  });

  const jsonCols = jsonConds.map(
    (c, i) => `${aliasOf.get(c.name)}.${ident(c.prop)} AS j${i}`
  );

  const sql =
    `SELECT ${[`${eid} AS eid`, ...jsonCols, ...cols].join(', ')} FROM ${from}${joins}${without}` +
    `${whereSql} ORDER BY ${orderSql}${limitSql}`;

  // The row keys are worked out once per query, not once per row
  const readers = selected.map((c, i) => ({
    columns: c.columns.map((col, j) => ({
      key: `v${i}_${j}`,
      name: col.name,
      type: col.type
    })),
    name: c.name,
    present: `p${i}`
  }));
  const read = (row: Record<string, unknown>): [Eid, Record<string, Data>] => {
    const data: Record<string, Data> = {};
    for (const reader of readers) {
      const present = row[reader.present];
      if (present === null || present === undefined) {
        continue;
      }
      const component: Data = {};
      for (const col of reader.columns) {
        component[col.name] = decodeValue(
          col.type,
          row[col.key],
          reader.name,
          col.name
        );
      }
      data[reader.name] = component;
    }
    return [Number(row.eid), data];
  };

  const readAll = (
    rows: Record<string, unknown>[]
  ): [Eid, Record<string, Data>][] => {
    if (pageInSql) {
      return rows.map(read);
    }
    const start = q.offset ?? 0;
    return rows
      .filter(row =>
        jsonConds.every((c, i) =>
          matchesCondition(
            c,
            decodeValue(c.column.type, row[`j${i}`], c.name, c.prop)
          )
        )
      )
      .slice(start, q.limit === undefined ? undefined : start + q.limit)
      .map(read);
  };

  return { args, readAll, sql };
};

export type SqliteBackendOptions = {
  /** Optional Host-supplied UUID for a new World (must match if reopening) */
  worldId?: string;
};

/**
 * Opens the SQLite backend over `db`, making its tables if they're missing
 * and upgrading older formats in place.
 *
 * A file from a newer storage format is refused with `newer_format` before
 * anything is written. Otherwise the tables are made, the definitions read,
 * the World ID ensured, and the file marked with the current format in one
 * transaction, so a failed open or upgrade leaves the file as it was. Only
 * then is the journal mode set. A read-only connection leaves the file
 * unchanged (spec/storage.md#the-format).
 */
export const sqliteBackend = (
  db: Database,
  options: SqliteBackendOptions = {}
): SqliteBackend => {
  refuseNewer(db);
  const suppliedWorldId =
    options.worldId === undefined
      ? undefined
      : normaliseWorldId(options.worldId);
  let currentWorldId = '';
  db.exec('PRAGMA foreign_keys = ON');
  db.exec('PRAGMA recursive_triggers = ON');
  db.exec('SAVEPOINT odgn_ecs_open');
  try {
    db.exec(SCHEMA);
    for (const { columns, name } of all<{ columns: string; name: string }>(
      db,
      'SELECT name, columns FROM ecs_components'
    )) {
      db.exec(changeSql(readDefinition(name, columns)));
    }
    if (!db.readonly) {
      db.exec(FORMAT_2_SCHEMA);
      const existing = all<{ value: string }>(
        db,
        "SELECT value FROM ecs_world_meta WHERE key = 'world_id'"
      )[0];
      if (existing) {
        const stored = normaliseWorldId(existing.value);
        if (suppliedWorldId !== undefined && suppliedWorldId !== stored) {
          throw new StoreError(
            'invalid_value',
            `World already has ID '${stored}', which differs from supplied '${suppliedWorldId}'.`
          );
        }
        currentWorldId = stored;
      } else {
        currentWorldId = suppliedWorldId ?? generateWorldId();
        db.exec(
          "INSERT INTO ecs_world_meta (key, value) VALUES ('world_id', ?1)",
          [currentWorldId]
        );
      }
      markFormat(db);
    } else {
      const hasWorldMeta =
        all<{ n: number }>(
          db,
          "SELECT count(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'ecs_world_meta'"
        )[0]!.n > 0;
      const existing = hasWorldMeta
        ? all<{ value: string }>(
            db,
            "SELECT value FROM ecs_world_meta WHERE key = 'world_id'"
          )[0]
        : undefined;
      if (existing) {
        const stored = normaliseWorldId(existing.value);
        if (suppliedWorldId !== undefined && suppliedWorldId !== stored) {
          throw new StoreError(
            'invalid_value',
            `World already has ID '${stored}', which differs from supplied '${suppliedWorldId}'.`
          );
        }
        currentWorldId = stored;
      } else if (suppliedWorldId !== undefined) {
        throw new StoreError(
          'invalid_value',
          'Cannot supply a World ID when opening a format 1 World read-only.'
        );
      }
    }
    db.exec('RELEASE odgn_ecs_open');
  } catch (error) {
    db.exec('ROLLBACK TO odgn_ecs_open');
    db.exec('RELEASE odgn_ecs_open');
    throw error;
  }
  db.applyJournalMode?.();

  const inSavepoint = <T>(name: string, fn: () => T): T => {
    const sp = ident(name);
    db.exec(`SAVEPOINT ${sp}`);
    try {
      const result = fn();
      db.exec(`RELEASE ${sp}`);
      return result;
    } catch (error) {
      db.exec(`ROLLBACK TO ${sp}`);
      db.exec(`RELEASE ${sp}`);
      edlReady = false;
      engineReady = false;
      throw error;
    }
  };

  const exists = (eid: Eid) =>
    all(db, 'SELECT 1 AS found FROM entities WHERE eid = ?1', [eid]).length > 0;

  /**
   * Why a write to `eid` failed. The write isn't checked first: a
   * component's `eid` references `entities`, so the database refuses one to
   * an entity that doesn't exist, and only then is it worth asking.
   */
  const writeError = (eid: Eid, name: string, error: unknown) => {
    const message = `Component '${name}': ${(error as Error).message}`;
    // Only a constraint failure is a portable error: a foreign key on a
    // missing entity, or a unique clash. Anything else is SQLite's own.
    if (!String((error as Error).message).includes('constraint failed')) {
      return new StoreError('sqlite', message);
    }
    return exists(eid)
      ? new StoreError('constraint', message)
      : new StoreError('unknown_entity', `No entity ${eid}.`);
  };

  let inExplicitTx = false;
  const openSavepoints: string[] = [];

  /** Runs a transaction statement, reporting a failure as SQLite's own */
  const txn = (sql: string) => {
    try {
      db.exec(sql);
    } catch (error) {
      throw new StoreError('sqlite', (error as Error).message);
    }
  };

  const refreshWorldId = () => {
    if (!tableExists('ecs_world_meta')) {
      return;
    }
    const row = all<{ value: string }>(
      db,
      "SELECT value FROM ecs_world_meta WHERE key = 'world_id'"
    )[0];
    if (row) {
      currentWorldId = row.value;
    }
  };

  const readDefinitions = () =>
    all<{ columns: string; name: string }>(
      db,
      'SELECT name, columns FROM ecs_components'
    ).map(({ columns, name }) => readDefinition(name, columns));

  const readRefDefinitions = () =>
    all<{ columns: string; name: string }>(
      db,
      "SELECT name, columns FROM ecs_components WHERE columns LIKE '%eid%'"
    ).map(({ columns, name }) => readDefinition(name, columns));

  const cascadeClosure = (
    root: Eid,
    cascadeCols: readonly [string, string][]
  ): Eid[] => {
    if (cascadeCols.length === 0) {
      return [root];
    }
    const toDelete = new Set<Eid>([root]);
    let frontier: Eid[] = [root];
    while (frontier.length > 0) {
      const next: Eid[] = [];
      forEachEidChunk(frontier, (chunk, placeholders) => {
        for (const [table, col] of cascadeCols) {
          for (const row of all<{ eid: Eid }>(
            db,
            `SELECT eid FROM ${table} WHERE ${col} IN (${placeholders})`,
            chunk
          )) {
            const holder = Number(row.eid);
            if (!toDelete.has(holder)) {
              toDelete.add(holder);
              next.push(holder);
            }
          }
        }
      });
      frontier = next;
    }
    return [...toDelete].sort((a, b) => a - b);
  };

  // -- Definitions ----------------------------------------------------------

  const fill = (c: Component, col: Column, where: string) => {
    const value = storedDefault(c, col);
    if (value !== null) {
      db.exec(
        `UPDATE ${ident(tableName(c))} SET ${ident(col.name)} = ?1${where}`,
        [value]
      );
    }
  };

  /**
   * Replaces nulls in the columns listed in `fills` with their defaults,
   * then checks uniqueness and References before copying the rows.
   */
  const rebuild = (c: Component, fills: Column[] = []) => {
    const table = ident(tableName(c));
    // Project defaults without writing through the old UNIQUE constraints.
    const args = fills.map(col => storedDefault(c, col));
    const fields = c.columns.map(col => {
      const name = ident(col.name);
      const index = fills.findIndex(fill => fill.name === col.name);
      return index < 0 ? name : `COALESCE(${name}, ?${index + 1}) AS ${name}`;
    });
    const source = fills.length
      ? `(SELECT eid, ${fields.join(', ')} FROM ${table})`
      : table;
    const duplicated = c.columns
      .filter(col => col.unique)
      .map(col => {
        const collate = col.caseInsensitive
          ? ' COLLATE NOCASE'
          : ' COLLATE BINARY';
        const n = count(
          db,
          `SELECT count(*) AS n FROM (SELECT 1 FROM ${source} WHERE ${ident(col.name)} IS NOT NULL ` +
            `GROUP BY ${ident(col.name)}${collate} HAVING count(*) > 1)`,
          args
        );
        return n > 0
          ? `'${col.name}' has ${n} value(s) held more than once`
          : '';
      })
      .filter(Boolean);
    if (duplicated.length > 0) {
      throw new StoreError(
        'incompatible_change',
        `Component '${c.name}' can't be made unique: ${duplicated.join(', ')}.`
      );
    }

    const dangling = c.columns
      .filter(col => col.type === 'eid')
      .map(col => {
        const n = count(
          db,
          `SELECT count(*) AS n FROM ${source} WHERE ${ident(col.name)} IS NOT NULL ` +
            `AND ${ident(col.name)} NOT IN (SELECT eid FROM entities)`,
          args
        );
        return n > 0 ? `${n} in '${col.name}'` : '';
      })
      .filter(Boolean);
    if (dangling.length > 0) {
      throw new StoreError(
        'dangling_reference',
        `Component '${c.name}' can't get its Reference keys: ${dangling.join(', ')} refer to entities that don't exist.`
      );
    }

    const next = `${tableName(c)}__rebuild`;
    const cols = ['eid', ...c.columns.map(col => col.name)]
      .map(ident)
      .join(', ');
    db.exec(createSql(c, next));
    db.exec(
      `INSERT INTO ${ident(next)} (${cols}) SELECT ${cols} FROM ${source}`,
      args
    );
    db.exec(
      `DROP TABLE ${table}; ALTER TABLE ${ident(next)} RENAME TO ${table}`
    );
  };

  /**
   * A table whose foreign keys aren't those its definition asks for, such as
   * one made before References had keys, is rebuilt with them. SQLite can't
   * add a foreign key to an existing table.
   */
  const ensureKeys = (c: Component) => {
    const actual = new Set(
      all<{ from: string; on_delete: string }>(
        db,
        'SELECT "from", on_delete FROM pragma_foreign_key_list(?1)',
        [tableName(c)]
      ).map(r => `${r.from} ${r.on_delete}`)
    );
    const wanted = foreignKeys(c);
    if (
      actual.size !== wanted.size ||
      [...wanted].some(key => !actual.has(key))
    ) {
      rebuild(c);
    }
  };

  const changeTable = (
    previous: Component,
    c: Component,
    steps: readonly Change[]
  ) => {
    const table = ident(tableName(c));
    const prevByName = new Map(previous.columns.map(col => [col.name, col]));
    const needsRebuild = steps.some(s => {
      if (s.kind === 'rebuild' || (s.kind === 'fill' && s.col.unique)) {
        return true;
      }
      if (s.kind === 'drop') {
        const col = prevByName.get(s.name);
        return col !== undefined && (col.unique || col.type === 'eid');
      }
      return false;
    });
    const fills: Column[] = [];
    for (const step of steps) {
      switch (step.kind) {
        case 'add':
          db.exec(`ALTER TABLE ${table} ADD COLUMN ${sqlColumn(step.col)}`);
          fill(c, step.col, '');
          break;
        case 'fill':
          if (needsRebuild) {
            fills.push(step.col);
          } else {
            fill(c, step.col, ` WHERE ${ident(step.col.name)} IS NULL`);
          }
          break;
        case 'drop':
          // SQLite won't drop an indexed, UNIQUE, or foreign-key column directly;
          // when rebuilding, rebuild() recreates the table without the column.
          db.exec(
            `DROP INDEX IF EXISTS ${ident(`i_${tableName(c)}_${step.name}`)}`
          );
          if (!needsRebuild) {
            try {
              db.exec(`ALTER TABLE ${table} DROP COLUMN ${ident(step.name)}`);
            } catch (error) {
              throw new StoreError(
                'incompatible_change',
                `Component '${c.name}' can't drop column '${step.name}': ${(error as Error).message}`
              );
            }
          }
          break;
        case 'rebuild':
          break;
      }
    }
    db.exec('UPDATE ecs_components SET columns = ?2 WHERE name = ?1', [
      c.name,
      toJSON(c)
    ]);
    if (needsRebuild) {
      rebuild(c, fills);
    }
  };

  const define = (
    previous: Component | undefined,
    next: Component,
    steps: readonly Change[]
  ) => {
    db.exec(dropChangeSql(next));
    let defined = previous;
    try {
      inSavepoint('odgn_ecs_define', () => {
        if (!previous) {
          db.exec(createSql(next));
          db.exec(
            'INSERT INTO ecs_components (name, columns) VALUES (?1, ?2)',
            [next.name, toJSON(next)]
          );
        } else if (toJSON(previous) !== toJSON(next)) {
          execAll(db, dropCascadeSql(previous));
          changeTable(previous, next, steps);
        }
        ensureKeys(next);
        // Every time, so a World made before a column was indexed or
        // cascaded gets its index or trigger
        execAll(db, indexSql(next));
        execAll(db, cascadeSql(next));
      });
      defined = next;
    } finally {
      // After any rebuild, which drops the table's triggers; on an error the
      // table is as it was, and gets them back
      if (defined) {
        db.exec(changeSql(defined));
      }
    }
  };

  // -- Queries ----------------------------------------------------------------

  const selectSql = (
    q: StoreQuery,
    selected: readonly Component[],
    raw: RawSql | undefined
  ): [Eid, Record<string, Data>][] => {
    if (selected.length > MAX_JOINS) {
      const parts: [Eid, Record<string, Data>][][] = [];
      // One read transaction, or part of the one that is open, so every
      // statement sees the same rows
      inSavepoint('odgn_ecs_select', () => {
        for (let i = 0; i < selected.length; i += MAX_JOINS) {
          parts.push(selectSql(q, selected.slice(i, i + MAX_JOINS), raw));
        }
      });
      return parts[0]!.map(([eid], row) => [
        eid,
        Object.assign({}, ...parts.map(p => p[row]![1])) as Record<string, Data>
      ]);
    }
    const p = plan(q, selected, raw);
    return p.readAll(all(db, p.sql, p.args));
  };

  const tableExists = (name: string) =>
    all(
      db,
      "SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = ?1",
      [name]
    ).length > 0;

  let edlReady = false;
  let engineReady = false;
  let metaReady = false;
  const largestLiveId = Number(
    all<{ id: number }>(
      db,
      'SELECT coalesce(max(eid), 0) AS id FROM entities'
    )[0]!.id
  );
  // Seed the monotonic timer ID floor from existing rows before any deletion
  // so reopening a World never reuses a cancelled/removed timer's id
  let nextTimerId = tableExists('ecs_engine_timers')
    ? Number(
        all<{ max_id: number | null }>(
          db,
          'SELECT max(id) AS max_id FROM ecs_engine_timers'
        )[0]?.max_id ?? 0
      )
    : 0;

  // If the file already holds EDL tables, install the temp reuse-cleanup
  // trigger now so ID reuse clears stale rows even before any EDL call
  if (!db.readonly && tableExists('edl_lineage')) {
    db.exec(EDL_REUSE_TRIGGER);
  }

  const ensureMeta = () => {
    if (metaReady) {
      return;
    }
    db.exec(
      'CREATE TABLE IF NOT EXISTS ecs_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)'
    );
    metaReady = true;
  };

  const ensureEngine = () => {
    if (engineReady && tableExists('ecs_engine_timers')) {
      return;
    }
    db.exec(ENGINE_SCHEMA);
    engineReady = true;
  };

  const engine: StoreEngineBackend = {
    cancelTimer: (owner, script, name) => {
      if (!tableExists('ecs_engine_timers')) {
        return;
      }
      db.exec(
        'DELETE FROM ecs_engine_timers WHERE owner = ?1 AND script = ?2 AND name = ?3',
        [owner, script, name]
      );
    },
    deleteWaiting: id => {
      if (!tableExists('ecs_engine_waiting')) {
        return;
      }
      db.exec('DELETE FROM ecs_engine_waiting WHERE id = ?1', [id]);
    },
    ensure: ensureEngine,
    getReceipt: key => {
      if (!tableExists('ecs_engine_receipts')) {
        return undefined;
      }
      const row = all<{
        key: string;
        result: string | null;
        world_time: number;
      }>(
        db,
        'SELECT key, world_time, result FROM ecs_engine_receipts WHERE key = ?1',
        [key]
      )[0];
      return row ? readReceipt(row) : undefined;
    },
    insertWaiting: (actor, input) => {
      ensureEngine();
      db.exec('INSERT INTO ecs_engine_waiting (actor, input) VALUES (?1, ?2)', [
        actor ?? null,
        input
      ]);
      return Number(
        all<{ id: number }>(db, 'SELECT last_insert_rowid() AS id')[0]!.id
      );
    },
    listReceipts: () => {
      if (!tableExists('ecs_engine_receipts')) {
        return [];
      }
      return all<{ key: string; result: string | null; world_time: number }>(
        db,
        'SELECT key, world_time, result FROM ecs_engine_receipts ORDER BY key ASC'
      ).map(readReceipt);
    },
    listTimers: (filter = {}) => {
      if (!tableExists('ecs_engine_timers')) {
        return [];
      }
      const conds: string[] = [];
      const args: unknown[] = [];
      if (filter.dueAt !== undefined) {
        conds.push(`at <= ?${args.length + 1}`);
        args.push(filter.dueAt);
      }
      if (filter.id !== undefined) {
        conds.push(`id = ?${args.length + 1}`);
        args.push(filter.id);
      }
      if (filter.owner !== undefined) {
        conds.push(`owner = ?${args.length + 1}`);
        args.push(filter.owner);
      }
      if (filter.script !== undefined) {
        conds.push(`script = ?${args.length + 1}`);
        args.push(filter.script);
      }
      const where = conds.length > 0 ? `WHERE ${conds.join(' AND ')} ` : '';
      const order =
        filter.dueAt !== undefined ? 'ORDER BY at, id' : 'ORDER BY id';
      return all<Record<string, unknown>>(
        db,
        `SELECT ${TIMER_COLUMNS} FROM ecs_engine_timers ${where}${order}`,
        args
      ).map(readTimer);
    },
    listWaiting: (): StoredWaiting[] => {
      if (!tableExists('ecs_engine_waiting')) {
        return [];
      }
      return all<{ actor: Eid | null; input: string }>(
        db,
        'SELECT actor, input FROM ecs_engine_waiting ORDER BY id'
      ).map(({ actor, input }) => ({
        actor: actor === null ? null : Number(actor),
        input
      }));
    },
    nextTimerAt: () => {
      if (!tableExists('ecs_engine_timers')) {
        return undefined;
      }
      const row = all<{ at: number | null }>(
        db,
        'SELECT min(at) AS at FROM ecs_engine_timers'
      )[0];
      return row?.at === null || row?.at === undefined
        ? undefined
        : Number(row.at);
    },
    pruneReceipts: (options: PruneReceiptsOptions = {}) => {
      if (!tableExists('ecs_engine_receipts')) {
        return 0;
      }
      if (options.keys !== undefined && options.keys.length === 0) {
        return 0;
      }
      const conds: string[] = [];
      const args: unknown[] = [];
      if (options.keys !== undefined) {
        args.push(JSON.stringify(options.keys));
        conds.push(`key IN (SELECT value FROM json_each(?${args.length}))`);
      }
      if (options.beforeWorldTime !== undefined) {
        args.push(options.beforeWorldTime);
        conds.push(`world_time < ?${args.length}`);
      }
      const where = conds.length > 0 ? ` WHERE ${conds.join(' AND ')}` : '';
      db.exec(`DELETE FROM ecs_engine_receipts${where}`, args);
      return Number(all<{ n: number }>(db, 'SELECT changes() AS n')[0]?.n ?? 0);
    },
    putReceipt: receipt => {
      ensureEngine();
      db.exec(
        'INSERT INTO ecs_engine_receipts (key, world_time, result) VALUES (?1, ?2, ?3)',
        [
          receipt.key,
          receipt.worldTime,
          receipt.hasResult ? stableJson(receipt.result) : null
        ]
      );
    },
    removeTimer: id => {
      if (!tableExists('ecs_engine_timers')) {
        return;
      }
      db.exec('DELETE FROM ecs_engine_timers WHERE id = ?1', [id]);
    },
    restoreTimer: t => {
      ensureEngine();
      inSavepoint('ecs_restore_timer', () => {
        db.exec(
          'DELETE FROM ecs_engine_timers WHERE id = ?1 OR (owner = ?2 AND script = ?3 AND name = ?4)',
          [t.id, t.owner, t.script, t.name]
        );
        db.exec(
          'INSERT INTO ecs_engine_timers (id, owner, script, name, at, message, args) ' +
            'VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)',
          [t.id, t.owner, t.script, t.name, t.at, t.message, t.args]
        );
        if (t.id > nextTimerId) {
          nextTimerId = t.id;
        }
      });
    },
    scheduleTimer: t => {
      ensureEngine();
      return inSavepoint('ecs_schedule_timer', () => {
        const currentMax = Number(
          all<{ max_id: number | null }>(
            db,
            'SELECT max(id) AS max_id FROM ecs_engine_timers'
          )[0]?.max_id ?? 0
        );
        // Monotonic floor prevents SQLite from reusing a cancelled/replaced
        // timer's id within an open engine (even on identical reschedules)
        const id = Math.max(currentMax, nextTimerId) + 1;
        nextTimerId = id;
        db.exec(
          'DELETE FROM ecs_engine_timers WHERE owner = ?1 AND script = ?2 AND name = ?3',
          [t.owner, t.script, t.name]
        );
        db.exec(
          'INSERT INTO ecs_engine_timers (id, owner, script, name, at, message, args) ' +
            'VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)',
          [id, t.owner, t.script, t.name, t.at, t.message, t.args]
        );
        return id;
      });
    },
    setWorldTime: ms => {
      ensureEngine();
      db.exec(
        "INSERT INTO ecs_engine_meta (key, value) VALUES ('world_time', ?1) " +
          'ON CONFLICT(key) DO UPDATE SET value = excluded.value',
        [String(ms)]
      );
    },
    takeWaiting: (): StoredWaiting[] => {
      if (!tableExists('ecs_engine_waiting')) {
        return [];
      }
      const rows = all<{ actor: Eid | null; input: string }>(
        db,
        'SELECT actor, input FROM ecs_engine_waiting ORDER BY id'
      ).map(({ actor, input }) => ({
        actor: actor === null ? null : Number(actor),
        input
      }));
      db.exec('DELETE FROM ecs_engine_waiting');
      return rows;
    },
    worldTime: () => {
      if (!tableExists('ecs_engine_meta')) {
        return 0;
      }
      const row = all<{ value: string }>(
        db,
        "SELECT value FROM ecs_engine_meta WHERE key = 'world_time'"
      )[0];
      return row ? parseStoredWorldTime(row.value) : 0;
    }
  };

  const ensureEdl = () => {
    if (edlReady && tableExists('edl_lineage')) {
      return;
    }
    db.exec(EDL_SCHEMA);
    db.exec(EDL_REUSE_TRIGGER);
    edlReady = true;
  };

  const hasEdlTable = (name: string) => tableExists(name);

  const edl: StoreEdlBackend = {
    atomLineage: name => {
      if (!hasEdlTable('edl_lineage')) {
        return undefined;
      }
      const row = all<{ bases: string }>(
        db,
        "SELECT bases FROM edl_lineage WHERE kind = 'atom' AND name = ?1",
        [name]
      )[0];
      return row ? (JSON.parse(row.bases) as string[]) : undefined;
    },
    atomNames: () => {
      if (!hasEdlTable('edl_lineage')) {
        return [];
      }
      return all<{ name: string }>(
        db,
        "SELECT name FROM edl_lineage WHERE kind = 'atom' ORDER BY rowid"
      ).map(r => r.name);
    },
    deleteDeletedName: name => {
      if (!hasEdlTable('edl_deleted_name')) {
        return;
      }
      db.exec('DELETE FROM edl_deleted_name WHERE name = ?1', [name]);
    },
    deletedNames: () => {
      if (!hasEdlTable('edl_deleted_name')) {
        return new Map();
      }
      return new Map(
        all<{ eid: number; name: string }>(
          db,
          'SELECT name, eid FROM edl_deleted_name'
        ).map(({ eid, name }) => [name, Number(eid)])
      );
    },
    ensure: ensureEdl,
    entityLineage: eid => {
      if (!hasEdlTable('edl_lineage')) {
        return [];
      }
      const row = all<{ bases: string }>(
        db,
        "SELECT bases FROM edl_lineage WHERE kind = 'entity' AND name = ?1 " +
          'AND EXISTS (SELECT 1 FROM entities WHERE eid = ?2)',
        [String(eid), eid]
      )[0];
      return row ? (JSON.parse(row.bases) as string[]) : [];
    },
    hash: () => {
      if (!hasEdlTable('edl_meta')) {
        return undefined;
      }
      const row = all<{ value: string }>(
        db,
        "SELECT value FROM edl_meta WHERE key = 'hash'"
      )[0];
      return row?.value;
    },
    putDeletedName: (name, eid) => {
      ensureEdl();
      db.exec(
        'INSERT OR REPLACE INTO edl_deleted_name (name, eid) VALUES (?1, ?2)',
        [name, eid]
      );
    },
    replaceAtoms: atoms => {
      ensureEdl();
      db.exec("DELETE FROM edl_lineage WHERE kind = 'atom'");
      db.exec("DELETE FROM edl_script_owner WHERE kind = 'atom'");
      for (const { bases, name, src } of atoms) {
        db.exec(
          'INSERT OR REPLACE INTO edl_lineage (kind, name, bases) VALUES (?1, ?2, ?3)',
          ['atom', name, JSON.stringify(bases)]
        );
        if (src) {
          db.exec(
            'INSERT OR REPLACE INTO edl_script_owner (kind, name, src) VALUES (?1, ?2, ?3)',
            ['atom', name, src]
          );
        }
      }
    },
    scriptOwners: (): ScriptOwner[] => {
      if (!hasEdlTable('edl_script_owner')) {
        return [];
      }
      return all<{ kind: string; name: string; src: string }>(
        db,
        "SELECT kind, name, src FROM edl_script_owner WHERE kind = 'atom' " +
          'OR CAST(name AS INTEGER) IN (SELECT eid FROM entities) ' +
          "ORDER BY kind = 'entity', rowid"
      ).map(({ kind, name, src }) =>
        kind === 'atom'
          ? { kind: 'atom', name, src }
          : { eid: Number(name), kind: 'entity', src }
      );
    },
    setEntityLineage: (eid, bases) => {
      ensureEdl();
      db.exec(
        'INSERT OR REPLACE INTO edl_lineage (kind, name, bases) VALUES (?1, ?2, ?3)',
        ['entity', String(eid), JSON.stringify(bases)]
      );
    },
    setHash: hash => {
      ensureEdl();
      db.exec(
        "INSERT OR REPLACE INTO edl_meta (key, value) VALUES ('hash', ?1)",
        [hash]
      );
    },
    setValues: (eid, values) => {
      ensureEdl();
      db.exec('DELETE FROM edl_value WHERE eid = ?1', [eid]);
      for (const [component, data] of Object.entries(values)) {
        db.exec(
          'INSERT INTO edl_value (eid, component, value) VALUES (?1, ?2, ?3)',
          [eid, component, stableJson(data)]
        );
      }
    },
    syncEntityScripts: entries => {
      ensureEdl();
      const existing = all<{ eid: number; src: string }>(
        db,
        "SELECT CAST(name AS INTEGER) AS eid, src FROM edl_script_owner WHERE kind = 'entity' " +
          'AND CAST(name AS INTEGER) IN (SELECT eid FROM entities) ORDER BY rowid'
      );
      const mentioned = new Set(entries.map(e => e.eid));
      const ordered: [Eid, string][] = [];
      for (const { eid, src } of entries) {
        if (src) {
          ordered.push([eid, src]);
        }
      }
      for (const { eid, src } of existing) {
        const id = Number(eid);
        if (!mentioned.has(id)) {
          ordered.push([id, src]);
        }
      }
      db.exec("DELETE FROM edl_script_owner WHERE kind = 'entity'");
      for (const [eid, src] of ordered) {
        db.exec(
          'INSERT OR REPLACE INTO edl_script_owner (kind, name, src) VALUES (?1, ?2, ?3)',
          ['entity', String(eid), src]
        );
      }
    },
    values: eid => {
      if (!hasEdlTable('edl_value')) {
        return {};
      }
      const rows = all<{ component: string; value: string }>(
        db,
        'SELECT component, value FROM edl_value WHERE eid = ?1 ' +
          'AND EXISTS (SELECT 1 FROM entities WHERE eid = ?1)',
        [eid]
      );
      const out: Record<string, Data> = {};
      for (const { component, value } of rows) {
        out[component] = JSON.parse(value) as Data;
      }
      return out;
    }
  };

  const host: StoreHostBackend = {
    collections: () => {
      if (!tableExists('ecs_host_collections')) {
        return new Map();
      }
      return new Map(
        all<{ key_type: HostKeyType; name: string }>(
          db,
          'SELECT name, key_type FROM ecs_host_collections ORDER BY name'
        ).map(r => [r.name, r.key_type])
      );
    },
    count: (collection, keyType) => {
      const table = hostTableName(keyType);
      const row = all<{ n: number }>(
        db,
        `SELECT count(*) AS n FROM ${table} WHERE collection = ?1`,
        [collection]
      )[0];
      return Number(row?.n ?? 0);
    },
    define: (collection, keyType) => {
      db.exec(
        'INSERT OR IGNORE INTO ecs_host_collections (name, key_type) VALUES (?1, ?2)',
        [collection, keyType]
      );
    },
    delete: (collection, keyType, key) => {
      const table = hostTableName(keyType);
      db.exec(`DELETE FROM ${table} WHERE collection = ?1 AND key = ?2`, [
        collection,
        key
      ]);
    },
    get: (collection, keyType, key): HostGetResult => {
      const table = hostTableName(keyType);
      const row = all<{ value: string }>(
        db,
        `SELECT value FROM ${table} WHERE collection = ?1 AND key = ?2`,
        [collection, key]
      )[0];
      if (!row) {
        return { found: false };
      }
      return { found: true, value: JSON.parse(row.value) };
    },
    put: (collection, keyType, key, value) => {
      const table = hostTableName(keyType);
      db.exec(
        `INSERT INTO ${table} (collection, key, value) VALUES (?1, ?2, ?3) ` +
          'ON CONFLICT(collection, key) DO UPDATE SET value = excluded.value',
        [collection, key, JSON.stringify(value)]
      );
    },
    scan: (collection, keyType, options: HostScanOptions = {}) => {
      const table = hostTableName(keyType);
      const conds = ['collection = ?1'];
      const args: unknown[] = [collection];
      if (options.from !== undefined) {
        args.push(options.from);
        conds.push(`key >= ?${args.length}`);
      }
      if (options.to !== undefined) {
        args.push(options.to);
        conds.push(`key <= ?${args.length}`);
      }
      const dir = options.order === 'desc' ? 'DESC' : 'ASC';
      let limitSql = '';
      if (options.limit !== undefined) {
        args.push(options.limit);
        limitSql = ` LIMIT ?${args.length}`;
      }
      const rows = all<{ key: HostKey; value: string }>(
        db,
        `SELECT key, value FROM ${table} WHERE ${conds.join(' AND ')} ORDER BY key ${dir}${limitSql}`,
        args
      );
      return rows.map(r => [
        keyType === 'int' ? Number(r.key) : String(r.key),
        JSON.parse(r.value)
      ]);
    }
  };

  const tableNames = () =>
    new Set(
      all<{ name: string }>(
        db,
        "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name"
      ).map(row => row.name)
    );

  const customTables = (names: Set<string>) => {
    const componentTables = new Set(
      all<{ name: string }>(db, 'SELECT name FROM ecs_components').map(r =>
        tableName(r.name)
      )
    );
    return [...names].filter(
      name =>
        !name.startsWith('sqlite_') &&
        !STANDARD_TABLES.has(name) &&
        !componentTables.has(name)
    );
  };

  const peekChanges = (): ChangeNote[] => {
    const rows = all<{ eid: Eid; existed: number; name: string }>(
      db,
      'SELECT eid, name, existed FROM temp.ecs_changes ORDER BY eid, name'
    );
    return rows.map(({ eid, existed, name }) => ({
      eid: Number(eid),
      existed: Boolean(existed),
      name
    }));
  };

  return {
    begin: () => {
      txn('BEGIN IMMEDIATE');
      inExplicitTx = true;
    },
    close: () => db.close(),
    commit: () => {
      txn('COMMIT');
      inExplicitTx = false;
      openSavepoints.length = 0;
    },
    ...entityAllocation(largestLiveId, eid => {
      db.exec('INSERT INTO entities (eid) VALUES (?1)', [eid]);
    }),
    customTables: {
      list: () => customTables(tableNames()),
      read: table =>
        all<Record<string, unknown>>(db, `SELECT * FROM ${ident(table)}`)
    },
    db,
    define,
    definition: name => {
      const row = all<{ columns: string }>(
        db,
        'SELECT columns FROM ecs_components WHERE name = ?1',
        [name]
      )[0];
      return row ? readDefinition(name, row.columns) : undefined;
    },
    definitions: readDefinitions,
    deleteEntity: eid => {
      try {
        const refDefs = readRefDefinitions();
        const refTables: string[] = [];
        const cascadeCols: [string, string][] = [];
        for (const c of refDefs) {
          let hasRef = false;
          const tbl = ident(tableName(c));
          for (const col of c.columns) {
            if (col.type !== 'eid') {
              continue;
            }
            if (col.onDelete === 'cascade') {
              hasRef = true;
              cascadeCols.push([tbl, ident(col.name)]);
            } else if (col.onDelete === 'restrict') {
              hasRef = true;
            }
          }
          if (hasRef) {
            refTables.push(tbl);
          }
        }
        if (refTables.length === 0) {
          db.exec('DELETE FROM entities WHERE eid = ?1', [eid]);
          return;
        }
        if (!exists(eid)) {
          return;
        }
        inSavepoint('odgn_ecs_delete', () => {
          const doomed = cascadeClosure(eid, cascadeCols);
          forEachEidChunk(doomed, (chunk, placeholders) => {
            for (const tbl of refTables) {
              db.exec(
                `DELETE FROM ${tbl} WHERE eid IN (${placeholders})`,
                chunk
              );
            }
          });
          forEachEidChunk(doomed, (chunk, placeholders) => {
            db.exec(
              `DELETE FROM entities WHERE eid IN (${placeholders})`,
              chunk
            );
          });
        });
      } catch (error) {
        if (
          String((error as Error).message).includes('FOREIGN KEY constraint')
        ) {
          throw new StoreError('referenced', `Entity ${eid} can't be deleted.`);
        }
        throw error;
      }
    },
    edl,
    engine,
    entities: () =>
      all<{ eid: Eid }>(db, 'SELECT eid FROM entities ORDER BY eid').map(r =>
        Number(r.eid)
      ),
    exists,
    frameTime: () => {
      if (!metaReady && !tableExists('ecs_meta')) {
        return 0;
      }
      metaReady = true;
      const row = all<{ value: string }>(
        db,
        "SELECT value FROM ecs_meta WHERE key = 'time'"
      )[0];
      return row ? (JSON.parse(row.value) as number) : 0;
    },
    host,
    inTransaction: () => inExplicitTx || openSavepoints.length > 0,
    name: 'sqlite',
    peekChanges,
    presentState: () => {
      const names = tableNames();
      const hasRows = (table: string, where = '1') =>
        names.has(table) &&
        all(db, `SELECT 1 FROM ${ident(table)} WHERE ${where} LIMIT 1`).length >
          0;
      return {
        components: hasRows('ecs_components'),
        customTables: customTables(names).length > 0,
        edl: EDL_TABLES.some(table => hasRows(table)),
        entities: hasRows('entities'),
        frameTime: hasRows('ecs_meta', "key = 'time' AND value <> '0'"),
        host: HOST_TABLES.some(table => hasRows(table)),
        receipts: hasRows('ecs_engine_receipts'),
        systems: hasRows('ecs_systems'),
        timers: hasRows('ecs_engine_timers'),
        unknownMetadata:
          hasRows('ecs_meta', "key IS NOT 'time'") ||
          hasRows('ecs_engine_meta', "key IS NOT 'world_time'") ||
          hasRows('ecs_world_meta', "key IS NOT 'world_id'"),
        waiting: hasRows('ecs_engine_waiting'),
        worldTime: hasRows(
          'ecs_engine_meta',
          "key = 'world_time' AND value <> '0'"
        )
      };
    },
    recordSystemRun: (name, at) => {
      db.exec(SYSTEMS_SCHEMA);
      db.exec(
        'INSERT INTO ecs_systems (name, last_run) VALUES (?1, ?2) ' +
          'ON CONFLICT(name) DO UPDATE SET last_run = excluded.last_run',
        [name, at]
      );
    },
    release: name => {
      txn(`RELEASE ${savepointName(name)}`);
      const idx = openSavepoints.lastIndexOf(name);
      if (idx !== -1) {
        openSavepoints.length = idx;
      }
    },
    remove: (c, eid) =>
      db.exec(`DELETE FROM ${ident(tableName(c))} WHERE eid = ?1`, [eid]),
    rollback: () => {
      txn('ROLLBACK');
      inExplicitTx = false;
      openSavepoints.length = 0;
      edlReady = false;
      engineReady = false;
      metaReady = false;
      refreshWorldId();
    },
    rollbackTo: name => {
      const sp = savepointName(name);
      txn(`ROLLBACK TO ${sp}`);
      txn(`RELEASE ${sp}`);
      const idx = openSavepoints.lastIndexOf(name);
      if (idx !== -1) {
        openSavepoints.length = idx;
      }
      edlReady = false;
      engineReady = false;
      metaReady = false;
      refreshWorldId();
    },
    savepoint: name => {
      txn(`SAVEPOINT ${savepointName(name)}`);
      openSavepoints.push(name);
    },
    select: (q, selected) => selectSql(q, selected, undefined),
    selectSql,
    setFrameTime: time => {
      ensureMeta();
      db.exec(
        "INSERT OR REPLACE INTO ecs_meta (key, value) VALUES ('time', ?1)",
        [JSON.stringify(time)]
      );
    },
    setWorldId: nextId => {
      const normalized = normaliseWorldId(nextId);
      db.exec(
        "INSERT INTO ecs_world_meta (key, value) VALUES ('world_id', ?1) " +
          'ON CONFLICT(key) DO UPDATE SET value = excluded.value',
        [normalized]
      );
      currentWorldId = normalized;
    },
    systemRuns: () => {
      if (!tableExists('ecs_systems')) {
        return new Map<string, number>();
      }
      return new Map(
        all<{ last_run: number; name: string }>(
          db,
          'SELECT name, last_run FROM ecs_systems'
        ).map(({ last_run, name }) => [name, Number(last_run)])
      );
    },
    takeChanges: () => {
      const notes = peekChanges();
      db.exec('DELETE FROM temp.ecs_changes');
      return notes;
    },
    worldId: () => currentWorldId,
    write: (c, rows) => {
      if (rows.length === 0) {
        return;
      }
      const encoded = rows.map(([eid, values]) => [
        eid,
        ...values.map((v, i) => toStored(c.columns[i]!, v))
      ]);
      const writeRow = (row: unknown[]) => {
        try {
          db.exec(upsertSql(c, 1), row);
        } catch (error) {
          throw writeError(row[0] as Eid, c.name, error);
        }
      };
      if (encoded.length === 1) {
        writeRow(encoded[0]!);
        return;
      }
      // SQLite checks foreign keys at statement end, so a later row for the
      // same entity in one multi-row upsert would overwrite an earlier
      // dangling eid Reference before it is checked.
      const hasDuplicateEid =
        c.columns.some(col => col.type === 'eid') &&
        new Set(rows.map(([eid]) => eid)).size < rows.length;
      const perStatement = hasDuplicateEid
        ? 1
        : Math.max(
            1,
            Math.min(PUT_BATCH, Math.floor(MAX_PARAMS / (c.columns.length + 1)))
          );
      inSavepoint('ecs_put_many', () => {
        for (let i = 0; i < encoded.length; i += perStatement) {
          const batch = encoded.slice(i, i + perStatement);
          if (batch.length === 1) {
            writeRow(batch[0]!);
            continue;
          }
          try {
            db.exec(upsertSql(c, batch.length), batch.flat());
          } catch {
            // A failed statement writes nothing; row by row finds the culprit
            for (const row of batch) {
              writeRow(row);
            }
          }
        }
      });
    }
  };
};

/**
 * SQLite ignores ASCII case in savepoint names, and the Store doesn't. The
 * code units in hex keep every name distinct, and apart from our own.
 */
const savepointName = (name: string) =>
  `sp_${Array.from({ length: name.length }, (_, i) =>
    name.charCodeAt(i).toString(16).padStart(4, '0')
  ).join('')}`;

const hostTableName = (keyType: HostKeyType): string =>
  keyType === 'int' ? 'ecs_host_items_int' : 'ecs_host_items_string';

const readReceipt = (row: {
  key: string;
  result: string | null;
  world_time: number;
}): StoredReceipt =>
  row.result === null
    ? { hasResult: false, key: row.key, worldTime: Number(row.world_time) }
    : {
        hasResult: true,
        key: row.key,
        result: JSON.parse(row.result),
        worldTime: Number(row.world_time)
      };
