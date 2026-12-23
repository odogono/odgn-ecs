import { relative } from 'node:path';

/** Formats a resolved file path relative to `cwd` when inside `cwd`, keeping sentinel labels intact. */
export const displayPath = (file: string, cwd: string): string => {
  if (file === '<input>' || file === '<left>' || file === '<right>') {
    return file;
  }
  const rel = relative(cwd, file);
  return rel && !rel.startsWith('..') ? rel : file;
};
