#!/usr/bin/env bun
// Prepares a coordinated release PR for all seven libraries (docs/release.md):
// optionally bumps every manifest, updates the SQLite README snippet and
// bun.lock, folds changelog/unreleased/*.md into CHANGELOG.md with the
// NorthTalk pairing intro, and removes the folded fragments.
//
//   bun tools/release/prepare.ts [<version>] [--date YYYY-MM-DD]
import {
  existsSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync
} from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';

import { STORAGE_FORMAT } from '../../impl/ts/ecs/src/store/format';
import {
  changelogSection,
  parseFragment,
  type Fragment
} from '../commits/fragment';
import { readNorthTalkPins } from '../northtalk/pins';
import { MANIFESTS, versionOf } from './versions';

const ROOT = resolve(import.meta.dir, '../..');
const DIR = join(ROOT, 'changelog/unreleased');
const CHANGELOG = join(ROOT, 'CHANGELOG.md');
const SQLITE_README = 'impl/elixir/odgn_ecs_sqlite/README.md';
const TITLE = '# Changelog';
const SEMVER = /^\d+\.\d+\.\d+$/;

/** Replaces the version in a package.json or mix.exs file */
export const bumpManifest = (
  path: string,
  text: string,
  version: string
): string => {
  if (path.endsWith('.json')) {
    const replaced = text.replace(
      /("version"\s*:\s*)"[^"]+"/,
      `$1"${version}"`
    );
    if (replaced === text && versionOf(path, text) !== version) {
      throw new Error(`${path}: could not find "version" field`);
    }
    return replaced;
  }
  const replaced = text.replace(/^(\s*@version\s+)"[^"]+"/m, `$1"${version}"`);
  if (replaced === text && versionOf(path, text) !== version) {
    throw new Error(`${path}: could not find @version attribute`);
  }
  return replaced;
};

/** Updates `{:odgn_ecs_sqlite, "~> x.y.z"}` in the Elixir SQLite README */
export const bumpSqliteReadme = (text: string, version: string): string => {
  const pattern = /(\{:odgn_ecs_sqlite,\s*"~>\s*)\d+\.\d+\.\d+("\})/;
  if (!pattern.test(text)) {
    throw new Error(
      `${SQLITE_README}: could not find {:odgn_ecs_sqlite, "~> x.y.z"}`
    );
  }
  return text.replace(pattern, `$1${version}$2`);
};

/** Renders the one-line summary inserted under `## <version> (<date>)` */
export const releaseIntro = ({
  northTalkHexVersion,
  northTalkTsVersion,
  storageFormat = STORAGE_FORMAT,
  version
}: {
  northTalkHexVersion: string;
  northTalkTsVersion: string;
  storageFormat?: number;
  version: string;
}): string =>
  `All seven libraries share v${version}. The adapters pair \`@northtalk/ts\` ${northTalkTsVersion} with Elixir \`north_talk\` ${northTalkHexVersion}, and World files use storage format ${storageFormat}.`;

/** Inserts `intro` between the section's `## ...` heading and its body */
export const withIntro = (section: string, intro: string): string => {
  const nl = section.indexOf('\n');
  if (nl === -1) {
    return `${section}\n\n${intro}\n`;
  }
  const heading = section.slice(0, nl);
  const body = section.slice(nl).replace(/^\n+/, '');
  return `${heading}\n\n${intro}\n\n${body}`;
};

/** The changelog with `section` added above every earlier release */
export const withSection = (changelog: string | undefined, section: string) => {
  const rest = (changelog ?? TITLE).replace(/^# Changelog\n*/, '');
  return `${TITLE}\n\n${section.trimEnd()}\n${rest ? `\n${rest}` : ''}`;
};

if (import.meta.main) {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: { date: { type: 'string' } }
  });
  const date = values.date ?? new Date().toISOString().slice(0, 10);
  const requested = positionals[0]?.replace(/^v/, '');
  if (requested !== undefined && !SEMVER.test(requested)) {
    console.error(
      `release: version must be X.Y.Z (got ${JSON.stringify(positionals[0])})`
    );
    process.exit(1);
  }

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

  if (requested) {
    for (const rel of MANIFESTS) {
      const full = join(ROOT, rel);
      writeFileSync(
        full,
        bumpManifest(rel, readFileSync(full, 'utf8'), requested)
      );
    }
    const sqliteReadmePath = join(ROOT, SQLITE_README);
    writeFileSync(
      sqliteReadmePath,
      bumpSqliteReadme(readFileSync(sqliteReadmePath, 'utf8'), requested)
    );
    const install = Bun.spawnSync(['bun', 'install'], {
      cwd: ROOT,
      stderr: 'inherit',
      stdout: 'inherit'
    });
    if (install.exitCode !== 0) {
      process.exit(install.exitCode ?? 1);
    }
  }

  const version =
    requested ??
    versionOf(MANIFESTS[0], readFileSync(join(ROOT, MANIFESTS[0]), 'utf8'));
  if (!version) {
    console.error(`release: ${MANIFESTS[0]} names no version`);
    process.exit(1);
  }

  const { northTalkHexVersion, northTalkTsVersion } = readNorthTalkPins(ROOT);
  const rawSection = changelogSection(`${version} (${date})`, fragments);
  const section = withIntro(
    rawSection,
    releaseIntro({ northTalkHexVersion, northTalkTsVersion, version })
  );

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
    `release: prepared ${version} (${MANIFESTS.length} manifests, ${names.length} fragments folded into CHANGELOG.md)`
  );
}
