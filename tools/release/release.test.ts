import { expect, test } from 'bun:test';

import { withSection } from './prepare';
import { hasSection, problems, versionOf } from './versions';

const agreeing = (v: string): [string, string][] => [
  ['impl/ts/ecs/package.json', v],
  ['impl/elixir/odgn_ecs/mix.exs', v]
];

test('reads a version from package.json and from mix.exs', () => {
  expect(versionOf('a/package.json', '{"version": "0.1.0"}')).toBe('0.1.0');
  expect(versionOf('a/mix.exs', '  @version "0.1.0"\n')).toBe('0.1.0');
  expect(versionOf('a/mix.exs', 'defmodule X do end')).toBeUndefined();
});

test('the versions must agree, and match the tag', () => {
  const base = { changelog: undefined, fragments: [], released: false };
  expect(
    problems({ ...base, tag: undefined, versions: agreeing('0.1.0') })
  ).toEqual([]);
  expect(
    problems({ ...base, tag: 'v0.1.0', versions: agreeing('0.1.0') })
  ).toEqual([]);
  expect(
    problems({ ...base, tag: 'v0.1.1', versions: agreeing('0.1.0') })
  ).toEqual(["the tag v0.1.1 isn't v0.1.0"]);
  expect(
    problems({
      ...base,
      tag: undefined,
      versions: [
        ['impl/ts/ecs/package.json', '0.1.0'],
        ['impl/elixir/odgn_ecs/mix.exs', '0.2.0']
      ]
    })[0]
  ).toContain('versions differ');
});

test('a release has its changelog section, and no fragments left', () => {
  const released = {
    released: true,
    tag: 'v0.1.0',
    versions: agreeing('0.1.0')
  };
  expect(
    problems({
      ...released,
      changelog: '# Changelog\n\n## 0.1.0 (2026-12-15)\n',
      fragments: []
    })
  ).toEqual([]);
  expect(
    problems({ ...released, changelog: undefined, fragments: ['a.md'] })
  ).toEqual([
    'CHANGELOG.md has no "## 0.1.0" section',
    'changelog/unreleased still holds a.md: run tools/release/prepare.ts'
  ]);
  expect(hasSection('## 0.1.01\n', '0.1.0')).toBe(false);
  expect(hasSection('## 0.1.0\n', '0.1.0')).toBe(true);
});

test('a new section goes above the earlier ones', () => {
  expect(withSection(undefined, '## 0.1.0\n\n- a\n')).toBe(
    '# Changelog\n\n## 0.1.0\n\n- a\n'
  );
  expect(
    withSection('# Changelog\n\n## 0.1.0\n\n- a\n', '## 0.2.0\n\n- b')
  ).toBe('# Changelog\n\n## 0.2.0\n\n- b\n\n## 0.1.0\n\n- a\n');
});
