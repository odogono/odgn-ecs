import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

import { parseCatalogue } from '@odgn/ecs/store';

import type { LoadedConfig } from './types';

export const CONFIG_FILENAME = 'edl.json';

const ALLOWED_KEYS = new Set(['catalogue', 'entries', 'roots']);

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigError';
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export const isFile = (path: string): boolean => {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
};

export const isDirectory = (path: string): boolean => {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
};

/**
 * Walks up from `startPath` (a file or directory) looking for `edl.json`.
 * Returns the resolved path of the nearest config file, or `undefined`.
 */
export const findConfig = (startPath: string): string | undefined => {
  const abs = resolve(startPath);
  let dir = isDirectory(abs) ? abs : dirname(abs);
  for (;;) {
    const candidate = join(dir, CONFIG_FILENAME);
    if (existsSync(candidate) && isFile(candidate)) {
      return candidate;
    }
    const parent = dirname(dir);
    if (parent === dir) {
      return undefined;
    }
    dir = parent;
  }
};

/** Parses and validates `edl.json` text, resolving paths relative to `configPath`. */
export const parseConfig = (text: string, configPath: string): LoadedConfig => {
  const absPath = resolve(configPath);
  const dir = dirname(absPath);

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new ConfigError(`Invalid JSON in ${absPath}: ${reason}`);
  }

  if (!isRecord(parsed)) {
    throw new ConfigError(`${absPath}: configuration must be a JSON object.`);
  }

  for (const key of Object.keys(parsed)) {
    if (!ALLOWED_KEYS.has(key)) {
      throw new ConfigError(
        `${absPath}: unknown configuration option '${key}'.`
      );
    }
  }

  const entries: string[] = [];
  if (parsed.entries !== undefined) {
    if (!Array.isArray(parsed.entries)) {
      throw new ConfigError(
        `${absPath}: "entries" must be an array of file paths.`
      );
    }
    for (const entry of parsed.entries) {
      if (typeof entry !== 'string' || entry.length === 0) {
        throw new ConfigError(
          `${absPath}: every entry in "entries" must be a non-empty string.`
        );
      }
      entries.push(resolve(dir, entry));
    }
  }

  const roots: Record<string, string> = {};
  if (parsed.roots !== undefined) {
    if (!isRecord(parsed.roots)) {
      throw new ConfigError(
        `${absPath}: "roots" must be an object mapping root names to directories.`
      );
    }
    for (const [name, target] of Object.entries(parsed.roots)) {
      if (name.length < 2 || name.includes(':')) {
        throw new ConfigError(
          `${absPath}: root name '${name}' must be at least 2 characters and contain no ':'.`
        );
      }
      if (typeof target !== 'string' || target.length === 0) {
        throw new ConfigError(
          `${absPath}: root '${name}' must map to a non-empty directory path.`
        );
      }
      roots[name] = resolve(dir, target);
    }
  }

  let catalogue: string | undefined;
  if (parsed.catalogue !== undefined) {
    if (typeof parsed.catalogue !== 'string' || parsed.catalogue.length === 0) {
      throw new ConfigError(
        `${absPath}: "catalogue" must be a non-empty file path.`
      );
    }
    catalogue = resolve(dir, parsed.catalogue);
  }

  return {
    catalogue,
    dir,
    entries,
    path: absPath,
    roots
  };
};

/** Loads and validates an `edl.json` file from disk. */
export const loadConfig = (configPath: string): LoadedConfig => {
  const absPath = resolve(configPath);
  let text: string;
  try {
    text = readFileSync(absPath, 'utf8');
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new ConfigError(`Cannot read config ${absPath}: ${reason}`);
  }
  return parseConfig(text, absPath);
};

const checkCatalogueKeys = (value: object, allowed: string[], path: string) => {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) {
      throw new ConfigError(`unknown field ${path}${key}.`);
    }
  }
};

// The Store has already validated the shape. Check the original keys because
// normalisation drops misspelled options. Object-valued defaults are user data.
export const parseProjectCatalogue = (text: string) => {
  const parsed = parseCatalogue(text);
  const input = JSON.parse(text) as { components: { columns: object[] }[] };
  checkCatalogueKeys(input, ['version', 'components'], '');
  for (const [i, component] of input.components.entries()) {
    const path = `components[${i}].`;
    checkCatalogueKeys(
      component,
      ['name', 'buildable', 'play_state', 'columns'],
      path
    );
    for (const [j, column] of component.columns.entries()) {
      checkCatalogueKeys(
        column,
        [
          'name',
          'type',
          'optional',
          'unique',
          'default',
          'index',
          'case_insensitive',
          'on_delete'
        ],
        `${path}columns[${j}].`
      );
    }
  }
  return parsed.components;
};
