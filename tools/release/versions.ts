#!/usr/bin/env bun
// Checks that the nine release manifests (five npm packages, three Mix
// projects, and the private `edl-vscode` extension) name the same version,
// and, for a release, that the tag and the changelog name it too
// (docs/release.md).
//
//   bun tools/release/versions.ts                    the versions agree
//   bun tools/release/versions.ts --tag v0.1.0       and the tag is theirs
//   bun tools/release/versions.ts --tag v0.1.0 --released
//                                                    and CHANGELOG.md has its
//                                                    section, with no
//                                                    unreleased fragments left
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';

const ROOT = resolve(import.meta.dir, '../..');

/** Every library and extension released together, as a manifest path */
export const MANIFESTS = [
  'impl/ts/ecs/package.json',
  'impl/ts/ecs-sqlite/package.json',
  'impl/ts/ecs-talk/package.json',
  'impl/ts/edl-tools/package.json',
  'impl/ts/ecs-talk-tools/package.json',
  'impl/ts/edl-vscode/package.json',
  'impl/elixir/odgn_ecs/mix.exs',
  'impl/elixir/odgn_ecs_sqlite/mix.exs',
  'impl/elixir/odgn_ecs_talk/mix.exs'
] as const;

/** Packed VS Code / Cursor extension filename for `version`. */
export const vsixFileName = (version: string): string =>
  `edl-vscode-${version}.vsix`;

/** A manifest's version: package.json's `version`, or mix.exs's `@version` */
export const versionOf = (path: string, text: string): string | undefined =>
  path.endsWith('.json')
    ? (JSON.parse(text) as { version?: string }).version
    : /^\s*@version\s+"([^"]+)"/m.exec(text)?.[1];

/** The changelog's section for `version`, `## 0.1.0`, with or without a date */
export const hasSection = (changelog: string, version: string) =>
  new RegExp(
    String.raw`^## ${version.replaceAll('.', String.raw`\.`)}(\s|$)`,
    'm'
  ).test(changelog);

/** What is wrong with the release, or nothing */
export const problems = ({
  changelog,
  fragments,
  released,
  tag,
  versions
}: {
  changelog: string | undefined;
  fragments: string[];
  released: boolean;
  tag: string | undefined;
  versions: [path: string, version: string | undefined][];
}): string[] => {
  const found = new Set(versions.map(([, v]) => v));
  const out: string[] = [];
  for (const [path, version] of versions) {
    if (!version) {
      out.push(`${path} names no version`);
    }
  }
  if (found.size > 1) {
    out.push(
      `the libraries' versions differ: ${versions
        .map(([path, v]) => `${path} ${v}`)
        .join(', ')}`
    );
  }
  const [version] = found;
  if (tag !== undefined && found.size === 1 && tag !== `v${version}`) {
    out.push(`the tag ${tag} isn't v${version}`);
  }
  if (released && version) {
    if (changelog === undefined || !hasSection(changelog, version)) {
      out.push(`CHANGELOG.md has no "## ${version}" section`);
    }
    if (fragments.length > 0) {
      out.push(
        `changelog/unreleased still holds ${fragments.join(', ')}: run tools/release/prepare.ts`
      );
    }
  }
  return out;
};

if (import.meta.main) {
  const { values } = parseArgs({
    options: { released: { type: 'boolean' }, tag: { type: 'string' } }
  });
  const versions = MANIFESTS.map(
    path =>
      [path, versionOf(path, readFileSync(join(ROOT, path), 'utf8'))] as [
        string,
        string | undefined
      ]
  );
  const changelogPath = join(ROOT, 'CHANGELOG.md');
  const found = problems({
    changelog: existsSync(changelogPath)
      ? readFileSync(changelogPath, 'utf8')
      : undefined,
    fragments: readdirSync(join(ROOT, 'changelog/unreleased')).filter(f =>
      f.endsWith('.md')
    ),
    released: values.released === true,
    tag: values.tag,
    versions
  });
  for (const problem of found) {
    console.error(`release: ${problem}`);
  }
  if (found.length > 0) {
    process.exit(1);
  }
  console.log(
    `release: all ${MANIFESTS.length} manifests specify ${versions[0]![1]}` +
      (values.tag ? `, tagged ${values.tag}` : '') +
      (values.released ? ', with its changelog' : '')
  );
}
