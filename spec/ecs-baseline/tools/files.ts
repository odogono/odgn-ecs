import { rmSync } from 'node:fs';

/** The files SQLite may keep beside a database */
export const SIDE_FILES = ['-wal', '-shm', '-journal'];

/** Deletes a database and its side files, and returns its path */
export const clearDatabaseFiles = (path: string) => {
  for (const suffix of ['', ...SIDE_FILES]) {
    rmSync(path + suffix, { force: true });
  }
  return path;
};
