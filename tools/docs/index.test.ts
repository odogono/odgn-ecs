// Checks that the docs agents navigate by still match the tree: every
// package is in the root AGENTS.md's Layout, and corpus/README.md has a row
// for every suite and names only runners that exist (CODING_STANDARDS.md).
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { expect, test } from 'bun:test';

const ROOT = resolve(import.meta.dir, '../..');

const read = (path: string) => readFileSync(join(ROOT, path), 'utf8');

const dirs = (path: string) =>
  readdirSync(join(ROOT, path), { withFileTypes: true })
    .filter(entry => entry.isDirectory() && !entry.name.startsWith('.'))
    .map(entry => entry.name);

test('the root AGENTS.md names every package and Mix project', () => {
  const layout = read('AGENTS.md');
  const missing = ['impl/ts', 'impl/elixir'].flatMap(parent =>
    dirs(parent)
      .filter(name => !layout.includes(`\`${name}\``))
      .map(name => `${parent}/${name}`)
  );
  expect(missing).toEqual([]);
});

test('corpus/README.md has a row for every suite', () => {
  const readme = read('corpus/README.md');
  const missing = dirs('corpus').filter(
    name => !readme.includes(`[\`${name}/\`](${name})`)
  );
  expect(missing).toEqual([]);
});

test('every runner corpus/README.md names exists', () => {
  const readme = read('corpus/README.md');
  const paths = [...readme.matchAll(/`(impl\/[^`\s]+)`/g)].map(m => m[1]!);
  expect(paths.length).toBeGreaterThan(0);
  expect(paths.filter(path => !existsSync(join(ROOT, path)))).toEqual([]);
});
