/**
 * Storage format version constants and World ID rules (ADR 0002, ADR 0004,
 * spec/storage.md#the-format). SQLite file inspection lives in
 * `@odgn/ecs-sqlite`.
 */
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

/** The error for a file from a newer format, which names both formats */
export const newerFormatError = (format: number) =>
  new StoreError(
    'newer_format',
    `The World file is format ${format}, newer than format ${STORAGE_FORMAT}, the newest this library knows. It was left unchanged.`
  );
