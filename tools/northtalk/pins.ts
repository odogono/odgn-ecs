#!/usr/bin/env bun
// Compare npm's gitHead with the Hex release tag, then fetch and install
// that revision to test Host Manifests with its CLI and language server.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { checkManifests } from './manifests';

const ROOT = resolve(import.meta.dir, '../..');
const TS_DIRS = ['impl/ts', 'examples'];

/**
 * The packages that must pin NorthTalk: the adapter in each
 * language. One that loses its pin fails the check, rather than leaving
 * fewer pins to compare.
 */
export const EXPECTED = [
  'impl/elixir/odgn_ecs_talk/mix.exs',
  'impl/ts/ecs-talk/package.json'
] as const;

/** Only accept an exact Hex requirement, with no source overrides. */
export const mixVersion = (source: string): string | undefined =>
  /^\s*\{:north_talk,\s*"==\s*(\d+\.\d+\.\d+)"\s*\}/m.exec(source)?.[1];

/** The problems with which files pin NorthTalk: a missing expected pin, or a
 * mix.exs that names `north_talk` without an exact Hex version */
export const missingPins = (
  pinned: ReadonlySet<string>,
  unpinnedMix: readonly string[]
): string[] => [
  ...EXPECTED.filter(file => !pinned.has(file)).map(
    file => `${file} must pin NorthTalk, and doesn't`
  ),
  ...unpinnedMix.map(
    file => `${file} names north_talk without an exact Hex version`
  )
];

/** What a package.json asks for `@northtalk/ts`, or undefined if nothing */
export const tsRange = (json: string): string | undefined =>
  (JSON.parse(json) as { dependencies?: Record<string, string> })
    .dependencies?.['@northtalk/ts'];

const EXACT = /^\d+\.\d+\.\d+$/;

/**
 * The one exact `@northtalk/ts` version every package names, or the
 * problems that keep there from being one
 */
export const tsVersion = (
  ts: ReadonlyMap<string, string>
): { errors: string[]; version?: string } => {
  if (ts.size === 0) {
    return { errors: ['no package.json depends on @northtalk/ts'] };
  }
  const errors = [...ts]
    .filter(([, range]) => !EXACT.test(range))
    .map(
      ([file, range]) =>
        `${file} must depend on an exact @northtalk/ts version, not ${range}`
    );
  const versions = new Set(ts.values());
  if (versions.size > 1) {
    errors.push(
      `the packages name different @northtalk/ts versions: ${[...ts]
        .map(([file, range]) => `${file} ${range}`)
        .join(', ')}`
    );
  }
  const [version] = versions;
  return errors.length === 0 ? { errors, version } : { errors };
};

/** The problems with these pins, if any */
export const pinErrors = (
  mix: ReadonlyMap<string, string>,
  ts: ReadonlyMap<string, string>,
  gitHead: string | undefined,
  hexCommit: string | undefined
): string[] => {
  const errors: string[] = [];
  if (mix.size === 0) {
    // a check that finds nothing to compare must not pass
    errors.push('no mix.exs pins north_talk; the Mix projects were not found');
  }
  const { errors: tsErrors, version } = tsVersion(ts);
  errors.push(...tsErrors);
  if (version && !gitHead) {
    errors.push(`@northtalk/ts ${version} has no gitHead in the registry`);
  }
  if (new Set(mix.values()).size > 1) {
    errors.push(
      `different north_talk versions: ${[...mix].map(([file, v]) => file + ' ' + v).join(', ')}`
    );
  }
  const [hexVersion] = mix.values();
  if (hexVersion && !hexCommit) {
    errors.push(`missing release tag elixir-v${hexVersion}`);
  } else if (hexCommit && gitHead && hexCommit !== gitHead) {
    errors.push(
      `north_talk ${hexVersion} is ${hexCommit}, but @northtalk/ts ${version} is ${gitHead}`
    );
  }
  return errors;
};

/** Reads the pinned `@northtalk/ts` version and Elixir `north_talk` version */
export const readNorthTalkPins = (
  root: string = ROOT
): { northTalkHexVersion: string; northTalkTsVersion: string } => {
  const [mixPath, tsPath] = EXPECTED;
  const northTalkHexVersion = mixVersion(
    readFileSync(join(root, mixPath), 'utf8')
  );
  const northTalkTsVersion = tsRange(readFileSync(join(root, tsPath), 'utf8'));
  if (!northTalkHexVersion) {
    throw new Error(`${mixPath} does not pin a north_talk version`);
  }
  if (!northTalkTsVersion) {
    throw new Error(`${tsPath} does not pin @northtalk/ts`);
  }
  return { northTalkHexVersion, northTalkTsVersion };
};

const fetchGitHead = async (version: string) => {
  const response = await fetch(
    `https://registry.npmjs.org/@northtalk/ts/${version}`
  );
  if (!response.ok) {
    throw new Error(`registry: @northtalk/ts ${version}: ${response.status}`);
  }
  return ((await response.json()) as { gitHead?: string }).gitHead;
};

/** Annotated tags have a separate peeled commit. Lightweight tags point to it directly. */
export const releaseCommit = (tag: string, output: string) => {
  const refs = new Map(
    output
      .trim()
      .split('\n')
      .map(line => {
        const [sha, ref] = line.split('\t');
        return [ref, sha] as const;
      })
  );
  return refs.get(tag + '^{}') ?? refs.get(tag);
};

const hexReleaseCommit = (version: string) => {
  const tag = `refs/tags/elixir-v${version}`;
  const refs = execFileSync(
    'git',
    ['ls-remote', 'https://github.com/odogono/odgn-talk.git', tag, tag + '^{}'],
    { encoding: 'utf8' }
  );
  return releaseCommit(tag, refs);
};

const read = (file: string) => {
  const path = join(ROOT, file);
  return existsSync(path) ? readFileSync(path, 'utf8') : undefined;
};

if (import.meta.main) {
  const mix = new Map<string, string>();
  const unpinnedMix: string[] = [];
  for (const dir of readdirSync(join(ROOT, 'impl/elixir'))) {
    const file = `impl/elixir/${dir}/mix.exs`;
    const source = read(file) ?? '';
    const hexVersion = mixVersion(source);
    if (hexVersion) {
      mix.set(file, hexVersion);
    } else if (source.includes(':north_talk')) {
      unpinnedMix.push(file);
    }
  }
  const ts = new Map<string, string>();
  for (const parent of TS_DIRS) {
    for (const dir of readdirSync(join(ROOT, parent))) {
      const file = `${parent}/${dir}/package.json`;
      const json = read(file);
      const range = json ? tsRange(json) : undefined;
      if (range) {
        ts.set(file, range);
      }
    }
  }
  const { version } = tsVersion(ts);
  const gitHead = version ? await fetchGitHead(version) : undefined;
  const [hexVersion] = mix.values();
  const hexCommit = hexVersion ? hexReleaseCommit(hexVersion) : undefined;
  const errors = [
    ...missingPins(new Set([...mix.keys(), ...ts.keys()]), unpinnedMix),
    ...pinErrors(mix, ts, gitHead, hexCommit)
  ];
  for (const error of errors) {
    console.error(`northtalk pins: ${error}`);
  }
  if (errors.length === 0) {
    checkManifests(gitHead);
    console.log(
      `northtalk pins: @northtalk/ts ${version} in ${ts.size} package.json files and north_talk ${hexVersion} in ${mix.size} mix.exs files at ${gitHead}`
    );
  }
  process.exit(errors.length === 0 ? 0 : 1);
}
