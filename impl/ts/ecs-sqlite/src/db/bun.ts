import type {
  Database as BunDatabase,
  Changes,
  SQLQueryBindings
} from 'bun:sqlite';

import { parseArgs } from './helpers';
import type {
  CreateDatabaseOptions,
  Database,
  Statement,
  StatementArgs,
  StatementRunResult
} from './index';

const createSqliteError = (error: unknown, sql: string) => {
  const message = error instanceof Error ? error.message : String(error);
  return new Error(`SQLite error: ${message}\nSQL: ${sql}`, { cause: error });
};

/**
 * Bun's own modules, loaded when a World opens on Bun rather than imported,
 * so a browser bundle of the store that never opens one still builds
 */
const builtin = <T>(id: string): T => {
  const module = (
    globalThis as { process?: { getBuiltinModule?: (id: string) => unknown } }
  ).process?.getBuiltinModule?.(id) as T | undefined;
  if (!module) {
    throw new Error(`${id} is only available in Bun`);
  }
  return module;
};
const fs = () => builtin<typeof import('node:fs')>('node:fs');

// Wrapper for Bun SQLite database
export class BunDatabaseWrapper implements Database {
  private db: BunDatabase;
  private journalMode?: 'OFF' | 'WAL';
  readonly readonly: boolean;

  constructor(
    db: BunDatabase,
    { journalMode, readonly = false }: BunDatabaseOptions = {}
  ) {
    this.db = db;
    this.journalMode = journalMode;
    this.readonly = readonly;
  }

  applyJournalMode(): void {
    if (this.journalMode && !this.readonly) {
      this.db.run(`PRAGMA journal_mode = ${this.journalMode};`);
    }
    this.journalMode = undefined;
  }

  export(): Uint8Array {
    return new Uint8Array(this.db.serialize());
  }

  close(): void {
    this.db.close();
  }

  addEntity(): number {
    const r = this.db.run('INSERT INTO entities DEFAULT VALUES');
    return r.lastInsertRowid as number;
  }

  exec(
    sql: string,
    input?: StatementArgs,
    ...rest: StatementArgs[]
  ): Changes | void {
    const args = parseArgs(input, ...rest);
    try {
      return !args
        ? this.db.run(sql)
        : this.db.query(sql).run(args as unknown as SQLQueryBindings);
    } catch (error) {
      throw createSqliteError(error, sql);
    }
  }

  query(
    sql: string,
    input?: StatementArgs,
    ...rest: StatementArgs[]
  ): unknown[] {
    const args = parseArgs(input, ...rest);
    return !args
      ? this.db.query(sql).all()
      : this.db.query(sql).all(args as unknown as SQLQueryBindings);
  }

  prepare(sql: string): Statement {
    const stmt = this.db.query(sql);
    // console.log('prepare', sql, stmt.toString());
    return {
      all: (args?: StatementArgs) =>
        stmt.all(args as unknown as SQLQueryBindings),
      finalize: () => stmt.finalize(),
      get: (input?: StatementArgs, ...rest: StatementArgs[]) => {
        const args = parseArgs(input, ...rest);
        return stmt.get(args as unknown as SQLQueryBindings);
      },
      getColumnNames: () => stmt.columnNames,
      iterate: (args?: StatementArgs) =>
        stmt.iterate(args as unknown as SQLQueryBindings),
      run: (input?: StatementArgs, ...rest: StatementArgs[]) => {
        const args = parseArgs(input, ...rest);
        if (!args) {
          return convertChangesToStatementRunResult(
            stmt.run() as unknown as Changes
          );
        }

        return convertChangesToStatementRunResult(
          stmt.run(args as SQLQueryBindings)
        );
      }
    };
  }

  // selectArray(sql: string): unknown[] {
  //   const stmt = this.db.prepare(sql);
  //   const result = stmt.all();
  //   stmt.finalize();
  //   return result as unknown[];
  // }

  // selectArrays(sql: string): unknown[][] {
  //   const stmt = this.db.prepare(sql);
  //   const result = stmt.all();
  //   stmt.finalize();
  //   return result as unknown[][];
  // }

  // selectObjects(sql: string): unknown[] {
  //   const stmt = this.db.prepare(sql);
  //   const result = stmt.all();
  //   stmt.finalize();
  //   return result as unknown[];
  // }

  // selectValue(sql: string): number {
  //   const stmt = this.db.prepare(sql);
  //   const result = stmt.get();
  //   stmt.finalize();
  //   return result as number;
  // }

  // lastInsertRowId(): number {
  //   return 0;
  // }

  saveToPath(path: string) {
    // if the file exists, delete it
    if (fs().existsSync(path)) {
      fs().unlinkSync(path);
    }

    this.db.run(`VACUUM main INTO '${path}'`);
  }

  transaction<T>(fn: () => T): T {
    return this.db.transaction(fn)() as T;
  }

  dump(): string {
    const dump: string[] = [];
    dump.push('PRAGMA foreign_keys=OFF;', 'BEGIN TRANSACTION;');

    // --- Schema (tables, indexes, triggers, views)
    const schema = this.db
      .query(
        `SELECT sql FROM sqlite_master 
      WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%'
      ORDER BY type='table' DESC, type, name;`
      )
      .all() as { sql: string }[];

    for (const { sql } of schema) {
      dump.push(sql + ';');
    }

    // --- Tables data
    const tables = this.db
      .query(
        "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'"
      )
      .all() as { name: string }[];

    for (const { name } of tables) {
      const rows = this.db.query(`SELECT * FROM ${name}`).all() as Record<
        string,
        unknown
      >[];
      const [first] = rows;
      if (!first) {
        continue;
      }

      const cols = Object.keys(first);

      for (const row of rows) {
        const values = cols
          .map(col => {
            const val = (row as Record<string, unknown>)[col];
            if (val === null) {
              return 'NULL';
            }
            if (typeof val === 'number') {
              return val.toString();
            }
            // eslint-disable-next-line @nkzw/no-instanceof -- BLOB detection; no structural alternative for Uint8Array
            if (val instanceof Uint8Array) {
              // BLOB → hex literal
              return `X'${Buffer.from(val).toString('hex')}'`;
            }
            // Text → single-quoted and escaped
            return `'${String(val).replaceAll("'", "''")}'`;
          })
          .join(', ');
        dump.push(
          `INSERT INTO ${name} (${cols
            .map(c => `"${c}"`)
            .join(', ')}) VALUES (${values});`
        );
      }
    }

    dump.push('COMMIT;');
    return dump.join('\n');
  }
}

// Factory function for Bun SQLite
export const createBunDatabaseInstance = async (
  options: CreateDatabaseOptions
): Promise<Database> => {
  const {
    clearExisting = false,
    path = ':memory:',
    readonly = false,
    walMode = path === ':memory:' ? 'OFF' : 'WAL'
  } = options;
  const { Database } = builtin<typeof import('bun:sqlite')>('bun:sqlite');

  if (path !== ':memory:' && clearExisting) {
    if (fs().existsSync(path)) {
      fs().unlinkSync(path);
    }
  }

  const db =
    readonly && needsSidecars(path)
      ? snapshot(Database, path)
      : new Database(path, { readonly, strict: true });

  // Set by the store once a World opens (`applyJournalMode`), as it writes
  // the file's header
  return new BunDatabaseWrapper(db, { journalMode: walMode, readonly });
};

type BunDatabaseOptions = { journalMode?: 'OFF' | 'WAL'; readonly?: boolean };

/**
 * Whether reading the file needs a -shm that isn't there: a read-only
 * connection can't open a closed WAL file without one, as it may not create
 * it. With no -shm, no connection has the file open, so all of it is in the
 * file itself, as in a copied backup.
 */
const needsSidecars = (path: string) =>
  path !== ':memory:' &&
  fs().existsSync(path) &&
  !fs().existsSync(`${path}-shm`) &&
  isWalFile(path);

/**
 * The closed WAL file at `path`, read into memory read-only, which never
 * touches the file. Its header names the rollback journal, as an in-memory
 * database can't be in WAL mode.
 */
const snapshot = (Database: typeof BunDatabase, path: string) => {
  const bytes = new Uint8Array(fs().readFileSync(path));
  bytes[18] = 1;
  bytes[19] = 1;
  return Database.deserialize(bytes, true);
};

/** Whether the file's header says it is in WAL mode: bytes 18 and 19 are 2 */
const isWalFile = (path: string) => {
  const header = new Uint8Array(20);
  const fd = fs().openSync(path, 'r');
  try {
    return fs().readSync(fd, header, 0, 20, 0) === 20 && header[18] === 2;
  } finally {
    fs().closeSync(fd);
  }
};

const convertChangesToStatementRunResult = (
  changes: Changes
): StatementRunResult => ({
  changes: Number(changes.changes),
  lastInsertRowId: Number(changes.lastInsertRowid)
});

/** Writes a database file's bytes at `path`, dropping its old journal */
export const replaceBunDatabase = (path: string, bytes: Uint8Array) => {
  for (const suffix of ['-wal', '-shm', '-journal']) {
    fs().rmSync(`${path}${suffix}`, { force: true });
  }
  fs().writeFileSync(path, bytes);
};
