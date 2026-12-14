#!/usr/bin/env bun
// Folds the unreleased changelog fragments into CHANGELOG.md, as the
// release's section, and deletes them: the one changelog for all seven
// libraries (docs/release.md). Run it in the release PR, after the versions
// are bumped.
//
//   bun tools/release/prepare.ts [--date YYYY-MM-DD]
import {
  existsSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync
} from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';

import {
  changelogSection,
  parseFragment,
  type Fragment
} from '../commits/fragment';
import { MANIFESTS, versionOf } from './versions';

const ROOT = resolve(import.meta.dir, '../..');
const DIR = join(ROOT, 'changelog/unreleased');
const CHANGELOG = join(ROOT, 'CHANGELOG.md');
const TITLE = '# Changelog';

/** The changelog with `section` added above every earlier release */
export const withSection = (changelog: string | undefined, section: string) => {
  const rest = (changelog ?? TITLE).replace(/^# Changelog\n*/, '');
  return `${TITLE}\n\n${section.trimEnd()}\n${rest ? `\n${rest}` : ''}`;
};

if (import.meta.main) {
  const { values } = parseArgs({ options: { date: { type: 'string' } } });
  const date = values.date ?? new Date().toISOString().slice(0, 10);
  const version = versionOf(
    MANIFESTS[0],
    readFileSync(join(ROOT, MANIFESTS[0]), 'utf8')
  );
  const names = readdirSync(DIR)
    .filter(n => n.endsWith('.md'))
    .sort();
  if (names.length === 0) {
    console.error('release: there are no unreleased fragments to fold in');
    process.exit(1);
  }
  const fragments: Fragment[] = [];
  for (const name of names) {
    const parsed = parseFragment(readFileSync(join(DIR, name), 'utf8'));
    if ('errors' in parsed) {
      console.error(
        `changelog/unreleased/${name}: ${parsed.errors.join('; ')}`
      );
      process.exit(1);
    }
    fragments.push(parsed.fragment);
  }
  const section = changelogSection(`${version} (${date})`, fragments);
  writeFileSync(
    CHANGELOG,
    withSection(
      existsSync(CHANGELOG) ? readFileSync(CHANGELOG, 'utf8') : undefined,
      section
    )
  );
  for (const name of names) {
    rmSync(join(DIR, name));
  }
  console.log(
    `release: CHANGELOG.md has ${version}, from ${names.length} fragments`
  );
}
