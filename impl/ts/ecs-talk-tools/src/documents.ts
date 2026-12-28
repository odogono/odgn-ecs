import { readFileSync } from 'node:fs';

import { parseStrictJson } from '@odgn/ecs/internal/edl';

export const readText = (path: string) => {
  const bytes = readFileSync(path);
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new Error(`${path}: invalid UTF-8`);
  }
};

export const record = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

// The input and index have independent versions, even while both are at 1.
export const readList = (
  text: string,
  path: string,
  key: string,
  version: number
) => {
  const data = parseStrictJson(text, path);
  if (!record(data) || data.version !== version) {
    const received = record(data) ? JSON.stringify(data.version) : undefined;
    throw new Error(
      `${path}: unsupported version ${received ?? '(missing)'}, expected ${version}`
    );
  }
  const list = data[key];
  if (!Array.isArray(list) || Object.keys(data).length !== 2) {
    throw new Error(`${path}: expected only version and a ${key} array`);
  }
  return list as unknown[];
};
