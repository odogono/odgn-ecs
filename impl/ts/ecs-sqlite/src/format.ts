/**
 * SQLite storage format inspection and marking (ADR 0002,
 * spec/storage.md#the-format).
 */
import {
  STORAGE_FORMAT,
  StoreError,
  newerFormatError,
  type FormatStatus,
  type StorageFormat
} from '@odgn/ecs/store';

import type { Database } from './db';

/** Store-owned tables added in format 2: World identity and typed Host collections */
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
);`;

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
          status: 'older',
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
