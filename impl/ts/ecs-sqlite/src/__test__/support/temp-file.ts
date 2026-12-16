// Temporary database files for tests, from Hero World's odgn-helpers/file.
import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const makeTempFile = (ext = '.tmp') =>
  join(tmpdir(), `odgn-ecs-${crypto.randomUUID()}${ext}`);

export const deleteTempFile = (filePath: string) => {
  rmSync(filePath, { force: true });
};
