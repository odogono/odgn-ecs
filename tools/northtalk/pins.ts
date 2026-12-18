#!/usr/bin/env bun
// Checks that every package using NorthTalk uses one odgn-talk commit:
// each mix.exs pins `north_talk` to a ref, and each TypeScript package that
// depends on `@northtalk/ts` names the same exact release, whose registry
// `gitHead` is the commit it was published from.
//
//   bun tools/northtalk/pins.ts
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';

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

/** The `north_talk` ref a mix.exs pins, or undefined if it has none */
export const mixRef = (source: string): string | undefined =>
  /\{:north_talk,[^}]*?ref:\s*"([0-9a-f]+)"/s.exec(source)?.[1];

/** The problems with which files pin NorthTalk: a missing expected pin, or a
 * mix.exs that names `north_talk` without a ref */
export const missingPins = (
  pinned: ReadonlySet<string>,
  unpinnedMix: readonly string[]
): string[] => [
  ...EXPECTED.filter(file => !pinned.has(file)).map(
    file => `${file} must pin NorthTalk, and doesn't`
  ),
  ...unpinnedMix.map(file => `${file} names north_talk without a ref`)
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
  gitHead: string | undefined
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
  for (const [file, ref] of mix) {
    if (gitHead && ref !== gitHead) {
      errors.push(
        `${file} pins odgn-talk ${ref}, but @northtalk/ts ${version} is ${gitHead}`
      );
    }
  }
  return errors;
};

/** Reads the pinned `@northtalk/ts` version and Elixir `north_talk` ref */
export const readNorthTalkPins = (
  root: string = ROOT
): { northTalkRef: string; northTalkTsVersion: string } => {
  const [mixPath, tsPath] = EXPECTED;
  const northTalkRef = mixRef(readFileSync(join(root, mixPath), 'utf8'));
  const northTalkTsVersion = tsRange(readFileSync(join(root, tsPath), 'utf8'));
  if (!northTalkRef) {
    throw new Error(`${mixPath} does not pin a north_talk ref`);
  }
  if (!northTalkTsVersion) {
    throw new Error(`${tsPath} does not pin @northtalk/ts`);
  }
  return { northTalkRef, northTalkTsVersion };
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
    const ref = mixRef(source);
    if (ref) {
      mix.set(file, ref);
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
  const errors = [
    ...missingPins(new Set([...mix.keys(), ...ts.keys()]), unpinnedMix),
    ...pinErrors(mix, ts, gitHead)
  ];
  for (const error of errors) {
    console.error(`northtalk pins: ${error}`);
  }
  if (errors.length === 0) {
    console.log(
      `northtalk pins: @northtalk/ts ${version} in ${ts.size} package.json files and ${mix.size} mix.exs files at ${gitHead}`
    );
  }
  process.exit(errors.length === 0 ? 0 : 1);
}
