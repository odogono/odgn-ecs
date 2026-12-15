/**
 * The storage format of a World file (ADR 0002, spec/storage.md#the-format),
 * as `OdgnEcs.Format` reads it. The format is `PRAGMA user_version`. A file
 * whose marker is 0 is unmarked: it is a new World if it holds neither
 * `entities` nor `ecs_components`, and format 1 otherwise.
 */
import type { Database } from '../db';
import { StoreError } from './error';

/** The newest format this library reads and writes */
export const STORAGE_FORMAT = 2;

const UUID_RE = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;

/** Validates and normalises a World ID (canonical lowercase UUID). */
export const normaliseWorldId = (id: string): string => {
  if (typeof id !== 'string' || !UUID_RE.test(id)) {
    throw new StoreError(
      'invalid_value',
      `World ID '${String(id)}' is not a valid UUID.`
    );
  }
  return id.toLowerCase();
};

/** Generates a new RFC 4122 UUIDv4 World ID using Web Crypto. */
export const generateWorldId = (): string => crypto.randomUUID().toLowerCase();

/** Tables added in format 2: World identity, Host collections and Step receipts */
export const FORMAT_2_SCHEMA = `CREATE TABLE IF NOT EXISTS ecs_world_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS ecs_host_collections (
  name TEXT PRIMARY KEY,
  key_type TEXT NOT NULL CHECK (key_type IN ('string', 'int'))
);
CREATE TABLE IF NOT EXISTS ecs_host_items_string (
  collection TEXT NOT NULL REFERENCES ecs_host_collections (name) ON DELETE CASCADE,
  key TEXT NOT NULL,
  value TEXT NOT NULL,
  PRIMARY KEY (collection, key)
);
CREATE TABLE IF NOT EXISTS ecs_host_items_int (
  collection TEXT NOT NULL REFERENCES ecs_host_collections (name) ON DELETE CASCADE,
  key INTEGER NOT NULL,
  value TEXT NOT NULL,
  PRIMARY KEY (collection, key)
);
CREATE TABLE IF NOT EXISTS ecs_engine_receipts (
  key TEXT PRIMARY KEY,
  world_time INTEGER NOT NULL,
  result TEXT
);`;

/**
 * What opening a World file would do:
 * - `new`: no World yet. Opening makes one in the current format.
 * - `current`: the current format. Opening marks it, if it is unmarked.
 * - `older`: an older format. Opening upgrades it in place, so a Host may
 *   back it up first.
 * - `newer`: a newer format. Opening refuses it and leaves it as it is.
 * - `invalid`: a negative marker, which no format has. Opening refuses it.
 */
export type FormatStatus = 'current' | 'invalid' | 'new' | 'newer' | 'older';

export type StorageFormat = {
  /** The file's format, or null for a new World */
  format: number | null;
  /** Whether the file's header holds the format */
  marked: boolean;
  status: FormatStatus;
  /** The newest format this library knows, `STORAGE_FORMAT` */
  supported: number;
};

/** The file's marker: `PRAGMA user_version`, 0 when unmarked */
export const formatMarker = (db: Database): number => {
  const row = db.query('PRAGMA user_version')[0] as
    { user_version: number } | undefined;
  return Number(row?.user_version ?? 0);
};

const holdsWorld = (db: Database) =>
  (
    db.query(
      "SELECT count(*) AS n FROM sqlite_master WHERE type = 'table' AND name IN ('entities', 'ecs_components')"
    )[0] as { n: number }
  ).n > 0;

/**
 * Reads a World file's format without writing to it, so a Host can decide
 * what to do (such as back the file up) before opening it
 */
export const storageFormat = (db: Database): StorageFormat => {
  const marker = formatMarker(db);
  if (marker === 0) {
    return holdsWorld(db)
      ? {
          format: 1,
          marked: false,
          status: STORAGE_FORMAT > 1 ? 'older' : 'current',
          supported: STORAGE_FORMAT
        }
      : {
          format: null,
          marked: false,
          status: 'new',
          supported: STORAGE_FORMAT
        };
  }
  if (marker < 0) {
    return {
      format: null,
      marked: true,
      status: 'invalid',
      supported: STORAGE_FORMAT
    };
  }
  const status: FormatStatus =
    marker > STORAGE_FORMAT
      ? 'newer'
      : marker < STORAGE_FORMAT
        ? 'older'
        : 'current';
  return { format: marker, marked: true, status, supported: STORAGE_FORMAT };
};

/** The error for a file from a newer format, which names both formats */
export const newerFormatError = (format: number) =>
  new StoreError(
    'newer_format',
    `The World file is format ${format}, newer than format ${STORAGE_FORMAT}, the newest this library knows. It was left unchanged.`
  );

/**
 * Throws `newer_format` for a file from a newer format, or `invalid_format`
 * for a negative marker, before any write
 */
export const refuseNewer = (db: Database) => {
  const marker = formatMarker(db);
  if (marker > STORAGE_FORMAT) {
    throw newerFormatError(marker);
  }
  if (marker < 0) {
    throw new StoreError(
      'invalid_format',
      `The World file's format marker is ${marker}, which names no format. It was left unchanged.`
    );
  }
};

/**
 * Sets `PRAGMA user_version` to the current format (`STORAGE_FORMAT`) if it
 * is below it. Run it last, inside the transaction that opens or upgrades
 * the World, so a failed open or upgrade leaves the file at its previous
 * format.
 */
export const markFormat = (db: Database) => {
  if (formatMarker(db) < STORAGE_FORMAT) {
    db.exec(`PRAGMA user_version = ${STORAGE_FORMAT}`);
  }
};
