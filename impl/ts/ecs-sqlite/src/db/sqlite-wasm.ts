import type {
  BindingSpec,
  SqlValue,
  Database as Sqlite3Database,
  Sqlite3Static
} from '@sqlite.org/sqlite-wasm';

import { convertKeysToNamedParams, isObject, parseArgs } from './helpers';
import type {
  CreateDatabaseOptions,
  Database,
  Statement,
  StatementArgs
} from './index';

const isLargeWholeDouble = (value: unknown): value is number =>
  typeof value === 'number' &&
  Number.isInteger(value) &&
  !Number.isSafeInteger(value);

const hasLargeWholeDouble = (args: StatementArgs | undefined): boolean => {
  if (!args) {
    return false;
  }
  if (Array.isArray(args)) {
    return args.some(isLargeWholeDouble);
  }
  if (isObject(args)) {
    return Object.values(args).some(isLargeWholeDouble);
  }
  return isLargeWholeDouble(args);
};

// `@sqlite.org/sqlite-wasm` binds any JS number where `Number.isInteger(v)` is
// true via `sqlite3_bind_int64`, overflowing 64-bit integers for large doubles
// such as `2^63` or `1e20`. Bind those explicitly as IEEE doubles instead.
const bindArgs = (
  sqlite3: Sqlite3Static,
  stmt: ReturnType<Sqlite3Database['prepare']>,
  args: StatementArgs
) => {
  if (!hasLargeWholeDouble(args)) {
    if (Array.isArray(args)) {
      stmt.bind(args as BindingSpec);
    } else if (isObject(args)) {
      stmt.bind(convertKeysToNamedParams(args) as BindingSpec);
    } else {
      stmt.bind(args as BindingSpec);
    }
    return;
  }
  const ptr = stmt.pointer!;
  if (Array.isArray(args)) {
    for (let i = 0; i < args.length; i++) {
      const val = args[i];
      if (isLargeWholeDouble(val)) {
        sqlite3.capi.sqlite3_bind_double(ptr, i + 1, val);
      } else {
        stmt.bind(i + 1, val as SqlValue);
      }
    }
    return;
  }
  if (isObject(args)) {
    const named = convertKeysToNamedParams(args);
    for (const [key, val] of Object.entries(named)) {
      const idx = sqlite3.capi.sqlite3_bind_parameter_index(ptr, key);
      if (idx <= 0) {
        continue;
      }
      if (isLargeWholeDouble(val)) {
        sqlite3.capi.sqlite3_bind_double(ptr, idx, val);
      } else {
        stmt.bind(idx, val as SqlValue);
      }
    }
    return;
  }
  if (isLargeWholeDouble(args)) {
    sqlite3.capi.sqlite3_bind_double(ptr, 1, args);
  } else {
    stmt.bind(1, args as SqlValue);
  }
};

const selectObjectsWithArgs = (
  db: Sqlite3Database,
  sqlite3: Sqlite3Static,
  sql: string,
  args: StatementArgs | undefined
): unknown[] => {
  if (!args) {
    return db.selectObjects(sql);
  }
  if (!hasLargeWholeDouble(args)) {
    return db.selectObjects(sql, args as unknown as BindingSpec);
  }
  const stmt = db.prepare(sql);
  try {
    bindArgs(sqlite3, stmt, args);
    const rows: unknown[] = [];
    while (stmt.step()) {
      rows.push(stmt.get({}));
    }
    return rows;
  } finally {
    stmt.finalize();
  }
};

// Wrapper for SQLite WASM database
export class WasmDatabaseWrapper implements Database {
  private db: Sqlite3Database;
  private sqlite3: Sqlite3Static;

  readonly readonly: boolean;

  constructor(db: Sqlite3Database, sqlite3: Sqlite3Static, readonly = false) {
    this.db = db;
    this.sqlite3 = sqlite3;
    this.readonly = readonly;
  }

  close(): void {
    this.db.close();
  }

  export(): Uint8Array {
    return this.sqlite3.capi.sqlite3_js_db_export(this.db);
  }

  exec(sql: string, input?: StatementArgs, ...rest: StatementArgs[]): void {
    const args = parseArgs(input, ...rest);
    if (!args) {
      this.db.exec(sql);
    } else {
      selectObjectsWithArgs(this.db, this.sqlite3, sql, args);
    }
  }

  query(
    sql: string,
    input?: StatementArgs,
    ...rest: StatementArgs[]
  ): unknown[] {
    const args = parseArgs(input, ...rest);
    return selectObjectsWithArgs(this.db, this.sqlite3, sql, args);
  }

  prepare(sql: string): Statement {
    // console.log('prepare', sql);
    const stmt = this.db.prepare(sql);
    const sqlite3 = this.sqlite3;
    return {
      all: (args?: StatementArgs) =>
        selectObjectsWithArgs(this.db, sqlite3, sql, args),
      finalize: () => {
        throw new Error('Method not implemented.');
      },
      get: (input?: StatementArgs, ...rest: StatementArgs[]) => {
        const args = parseArgs(input, ...rest);
        // console.log('get', sql, args);
        stmt.reset();
        if (args) {
          bindArgs(sqlite3, stmt, args);
        }
        if (stmt.step()) {
          const result = stmt.get({});
          // console.log('result', result);
          return result;
        }
        return null;
      },
      getColumnNames: () => {
        throw new Error('Method not implemented.');
      },
      iterate: (args?: StatementArgs) => {
        stmt.reset();
        if (args) {
          bindArgs(sqlite3, stmt, args);
        }
        return {
          *[Symbol.iterator]() {
            while (stmt.step()) {
              yield stmt.get({});
            }
          }
        };
      },
      run: (input?: StatementArgs, ...rest: StatementArgs[]) => {
        const args = parseArgs(input, ...rest);
        stmt.reset();
        if (args) {
          bindArgs(sqlite3, stmt, args);
        }
        stmt.step();
        return {
          changes: this.changes(),
          lastInsertRowId: this.lastInsertRowId()
        };
      }
    };
  }

  changes(): number {
    return this.sqlite3.capi.sqlite3_changes(this.db) as number;
  }

  lastInsertRowId(): number {
    const rowid = this.sqlite3.capi.sqlite3_last_insert_rowid(
      this.db
    ) as bigint;

    // Check if it's within JS safe integer range
    if (rowid > Number.MAX_SAFE_INTEGER || rowid < Number.MIN_SAFE_INTEGER) {
      throw new Error(
        `Rowid ${rowid} is outside the safe JS integer range. Use BigInt instead.`
      );
    }

    return Number(rowid);
  }

  saveToPath(path: string) {
    const binary = this.sqlite3.capi.sqlite3_js_db_export(this.db);
    Bun.write(path, binary);
  }

  /**
   * Runs `fn` in a transaction, or in a savepoint within one already open,
   * as Bun's driver nests them
   */
  transaction<T>(fn: () => T): T {
    const open = this.sqlite3.capi.sqlite3_get_autocommit(this.db) === 0;
    return open ? this.db.savepoint(fn) : this.db.transaction(fn);
  }

  dump(): string {
    return '# not implemented';
  }
}

// Factory function for SQLite WASM
const loadSqlite3 = async () => {
  const sqliteWasm = await import('@sqlite.org/sqlite-wasm');
  // the package declares init() with no arguments, but its runtime takes
  // Emscripten module options such as print and printErr
  const init = sqliteWasm.default as unknown as (
    options: Record<string, unknown>
  ) => ReturnType<typeof sqliteWasm.default>;
  return init({
    print: () => {},
    printErr: () => {}
  });
};

export const createWasmDatabaseInstance = async (
  options: CreateDatabaseOptions
): Promise<Database> => {
  const {
    enableTracing = false,
    opfs = false,
    path = ':memory:',
    readonly = false
  } = options;
  const sqlite3 = await loadSqlite3();

  // 'r' opens an existing database read-only; 'c' creates one if missing
  let flags = readonly ? 'r' : 'c';
  if (enableTracing) {
    flags += 't';
  }

  let db: Sqlite3Database;
  if (opfs) {
    // only a Worker with the Origin Private File System has OpfsDb
    const { OpfsDb } = sqlite3.oo1 as {
      OpfsDb?: new (path: string, flags: string) => Sqlite3Database;
    };
    if (!OpfsDb) {
      throw new Error('OPFS is not available here: open it from a Worker');
    }
    db = new OpfsDb(path, flags);
  } else {
    db = new sqlite3.oo1.DB(path, flags);
  }

  if (!enableTracing) {
    // @ts-expect-error - sqlite3_trace_v2 claims 3 args, but it's actually 4
    sqlite3.capi.sqlite3_trace_v2(db, 0, null, 0);
  }

  sqlite3.config.error = (errCode: number, msg: string) => {
    // Suppress or redirect SQLite error logs
    // console.warn('SQLite error:', errCode, msg);
  };

  // NOTE doesnt affect performance sadly
  // db.exec(`
  //   PRAGMA synchronous = OFF;
  //   PRAGMA journal_mode = MEMORY;
  //   PRAGMA temp_store = MEMORY;
  // `);

  return new WasmDatabaseWrapper(db, sqlite3, readonly);
};

/**
 * Puts an SQLite file's bytes in place of the database at `path` in OPFS,
 * as loading a save does. Close the database there first. Only a Worker has
 * OPFS.
 */
export const importWasmDatabase = async (path: string, bytes: Uint8Array) => {
  const sqlite3 = await loadSqlite3();
  const { OpfsDb } = sqlite3.oo1 as {
    OpfsDb?: { importDb: (path: string, bytes: Uint8Array) => unknown };
  };
  if (!OpfsDb) {
    throw new Error('OPFS is not available here: open it from a Worker');
  }
  OpfsDb.importDb(path, bytes);
};
