import type { StoreBackend } from './backend';
import { StoreError } from './error';

/**
 * Options forwarded to a registered SQLite backend opener when a caller opens
 * a World with a path or SQLite-specific options (ADR 0004).
 */
export type SqliteOpenOptions = {
  cacheSize?: number;
  clearExisting?: boolean;
  dbType?: string;
  enableTracing?: boolean;
  journalMode?: string;
  opfs?: boolean;
  pageSize?: number;
  path?: string;
  readonly?: boolean;
  type?: string;
  walMode?: 'WAL' | 'OFF';
  worldId?: string;
};

export type SqliteBackendOpener = (
  options: SqliteOpenOptions
) => Promise<StoreBackend>;

let sqliteOpener: SqliteBackendOpener | undefined;

/**
 * Registers the optional SQLite backend opener (called by
 * `@odgn/ecs-sqlite`'s `registerSqliteBackend()`). Pass `undefined` to clear.
 */
export const registerSqliteOpener = (
  opener: SqliteBackendOpener | undefined
): void => {
  sqliteOpener = opener;
};

/** Opens a SQLite StoreBackend via the registered opener, or fails clearly */
export const openRegisteredSqliteBackend = (
  options: SqliteOpenOptions
): Promise<StoreBackend> => {
  if (!sqliteOpener) {
    throw new StoreError(
      'unavailable_backend',
      "SQLite backend is not configured. Install '@odgn/ecs-sqlite' and pass a sqliteBackend(...) or call registerSqliteBackend()."
    );
  }
  return sqliteOpener(options);
};
