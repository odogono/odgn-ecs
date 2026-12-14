import { expect, test } from 'bun:test';

import {
  EXPECTED,
  missingPins,
  mixRef,
  pinErrors,
  tsRange,
  tsVersion
} from './pins';

const HEAD = '5bae9a9938925d7609476726b4cc8b5acd33277e';
const TALK = 'impl/ts/ecs-talk/package.json';
const ENGINE = 'impl/ts/ecs-engine/package.json';
const MIX = new Map([['a/mix.exs', HEAD]]);

test('reads the ref a mix.exs pins', () => {
  const source = `{:north_talk,\n github: "odogono/odgn-talk",\n sparse: "impl/elixir",\n ref: "${HEAD}"},`;
  expect(mixRef(source)).toBe(HEAD);
  expect(mixRef('{:jason, "~> 1.4"}')).toBeUndefined();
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
        [ENGINE, '0.7.0']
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
      [ENGINE, '0.6.0']
    ])
  );
  expect(version).toBeUndefined();
  expect(errors).toEqual([
    `the packages name different @northtalk/ts versions: ${TALK} 0.7.0, ${ENGINE} 0.6.0`
  ]);
});

test('accepts pins on one commit, and names a mix.exs that differs', () => {
  const ts = new Map([[TALK, '0.7.0']]);
  expect(pinErrors(MIX, ts, HEAD)).toEqual([]);
  expect(
    pinErrors(new Map([...MIX, ['b/mix.exs', 'abc123']]), ts, HEAD)
  ).toEqual([
    `b/mix.exs pins odgn-talk abc123, but @northtalk/ts 0.7.0 is ${HEAD}`
  ]);
  expect(pinErrors(MIX, ts, undefined)).toEqual([
    '@northtalk/ts 0.7.0 has no gitHead in the registry'
  ]);
});

test('fails when it finds nothing to compare', () => {
  expect(pinErrors(new Map(), new Map(), undefined)).toEqual([
    'no mix.exs pins north_talk; the Mix projects were not found',
    'no package.json depends on @northtalk/ts'
  ]);
});

test('names an expected package that lost its pin, and a ref-less mix.exs', () => {
  expect(missingPins(new Set(EXPECTED), [])).toEqual([]);
  const [lost, ...rest] = EXPECTED;
  expect(missingPins(new Set(rest), ['impl/elixir/x/mix.exs'])).toEqual([
    `${lost} must pin NorthTalk, and doesn't`,
    'impl/elixir/x/mix.exs names north_talk without a ref'
  ]);
});
