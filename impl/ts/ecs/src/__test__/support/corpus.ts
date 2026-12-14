import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

/** The repository's corpus/ (corpus/README.md) */
export const CORPUS = join(import.meta.dir, '../../../../../../corpus');

/**
 * The files of one suite in corpus/, by name. A missing or empty suite, or a
 * file without cases, fails the run rather than passing with nothing tested.
 */
export const suite = <T extends { cases: unknown[] }>(
  name: string
): [file: string, spec: T][] => {
  const dir = join(CORPUS, name);
  const files = readdirSync(dir).filter(f => f.endsWith('.json'));
  if (files.length === 0) {
    throw new Error(`corpus/${name} has no cases`);
  }
  return files.map(file => {
    const spec = JSON.parse(readFileSync(join(dir, file), 'utf8')) as T;
    if (!Array.isArray(spec.cases) || spec.cases.length === 0) {
      throw new Error(`corpus/${name}/${file} has no cases`);
    }
    return [file, spec];
  });
};
