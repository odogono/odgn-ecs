import { expect, test } from 'bun:test';

import {
  EXPECTED,
  missingPins,
  mixVersion,
  pinErrors,
  releaseCommit,
  tsRange,
  tsVersion
} from './pins';

const HEAD = '5bae9a9938925d7609476726b4cc8b5acd33277e';
const TALK = 'impl/ts/ecs-talk/package.json';
const OTHER = 'examples/other/package.json';
const MIX = new Map([['a/mix.exs', '0.7.0']]);

test('requires an exact Hex version', () => {
  expect(mixVersion('{:north_talk, "== 0.7.0"}')).toBe('0.7.0');
  expect(mixVersion('{:north_talk, "~> 0.7.0"}')).toBeUndefined();
  expect(
    mixVersion('{:north_talk, github: "odogono/odgn-talk", ref: "abc"}')
  ).toBeUndefined();
  expect(
    mixVersion('{:north_talk, "== 0.7.0", path: "../talk"}')
  ).toBeUndefined();
});

test('resolves annotated and lightweight Elixir tags', () => {
  const tag = 'refs/tags/elixir-v0.7.0';
  expect(releaseCommit(tag, `abc\t${tag}\n${HEAD}\t${tag}^{}\n`)).toBe(HEAD);
  expect(releaseCommit(tag, `${HEAD}\t${tag}\n`)).toBe(HEAD);
  expect(releaseCommit(tag, '')).toBeUndefined();
});

test('reads what a package.json asks for @northtalk/ts', () => {
  expect(tsRange('{"dependencies":{"@northtalk/ts":"0.7.0"}}')).toBe('0.7.0');
  expect(tsRange('{"dependencies":{"zod":"^4"}}')).toBeUndefined();
});

test('takes one exact version that every package names', () => {
  expect(
    tsVersion(
      new Map([
        [TALK, '0.7.0'],
        [OTHER, '0.7.0']
      ])
    )
  ).toEqual({ errors: [], version: '0.7.0' });
  expect(tsVersion(new Map([[TALK, '^0.7.0']])).errors).toEqual([
    `${TALK} must depend on an exact @northtalk/ts version, not ^0.7.0`
  ]);
});

test('fails when two packages name different versions', () => {
  const { errors, version } = tsVersion(
    new Map([
      [TALK, '0.7.0'],
      [OTHER, '0.6.0']
    ])
  );
  expect(version).toBeUndefined();
  expect(errors).toEqual([
    `the packages name different @northtalk/ts versions: ${TALK} 0.7.0, ${OTHER} 0.6.0`
  ]);
});

test('checks the npm commit against the Elixir release tag', () => {
  const ts = new Map([[TALK, '0.20.0']]);
  expect(pinErrors(MIX, ts, HEAD, HEAD)).toEqual([]);
  expect(pinErrors(MIX, ts, HEAD, 'abc123')).toEqual([
    `north_talk 0.7.0 is abc123, but @northtalk/ts 0.20.0 is ${HEAD}`
  ]);
  expect(pinErrors(MIX, ts, HEAD, undefined)).toEqual([
    'missing release tag elixir-v0.7.0'
  ]);
  expect(pinErrors(MIX, ts, undefined, HEAD)).toEqual([
    '@northtalk/ts 0.20.0 has no gitHead in the registry'
  ]);
  expect(
    pinErrors(new Map([...MIX, ['b/mix.exs', '0.6.0']]), ts, HEAD, HEAD)
  ).toEqual([
    'different north_talk versions: a/mix.exs 0.7.0, b/mix.exs 0.6.0'
  ]);
});

test('fails when it finds nothing to compare', () => {
  expect(pinErrors(new Map(), new Map(), undefined, undefined)).toEqual([
    'no mix.exs pins north_talk; the Mix projects were not found',
    'no package.json depends on @northtalk/ts'
  ]);
});

test('names an expected package that lost its pin, and an unpinned mix.exs', () => {
  expect(missingPins(new Set(EXPECTED), [])).toEqual([]);
  const [lost, ...rest] = EXPECTED;
  expect(missingPins(new Set(rest), ['impl/elixir/x/mix.exs'])).toEqual([
    `${lost} must pin NorthTalk, and doesn't`,
    'impl/elixir/x/mix.exs names north_talk without an exact Hex version'
  ]);
});
