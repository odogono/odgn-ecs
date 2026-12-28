import { expect, test } from 'bun:test';

import { extractChangelogSection, formatReleaseNotes } from './notes';
import {
  bumpManifest,
  bumpSqliteReadme,
  releaseIntro,
  withIntro,
  withSection
} from './prepare';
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

test('bumps package.json, mix.exs, and SQLite README versions', () => {
  expect(
    bumpManifest('a/package.json', '{\n  "version": "0.3.0"\n}\n', '0.4.0')
  ).toBe('{\n  "version": "0.4.0"\n}\n');
  expect(
    bumpManifest('a/mix.exs', '  @version "0.3.0"\n  @source "x"\n', '0.4.0')
  ).toBe('  @version "0.4.0"\n  @source "x"\n');
  expect(
    bumpSqliteReadme(
      'Adding `{:odgn_ecs_sqlite, "~> 0.3.0"}` enables it.',
      '0.4.0'
    )
  ).toBe('Adding `{:odgn_ecs_sqlite, "~> 0.4.0"}` enables it.');
  expect(() => bumpSqliteReadme('no version snippet here', '0.4.0')).toThrow(
    'could not find {:odgn_ecs_sqlite, "~> x.y.z"}'
  );
});

test('inserts the release intro under the changelog heading', () => {
  const intro = releaseIntro({
    northTalkHexVersion: '0.7.0',
    northTalkTsVersion: '0.20.0',
    version: '0.4.0'
  });
  expect(
    withIntro('## 0.4.0 (2026-12-18)\n\n### Added\n\n- item\n', intro)
  ).toBe(`## 0.4.0 (2026-12-18)\n\n${intro}\n\n### Added\n\n- item\n`);
});

test('extracts a changelog section and formats GitHub release notes', () => {
  const changelog =
    '# Changelog\n\n## 0.4.0 (2026-12-18)\n\n### Added\n\n- feat A\n\n## 0.3.0 (2026-12-17)\n\n- old\n';
  const section = extractChangelogSection(changelog, '0.4.0');
  expect(section).toBe('### Added\n\n- feat A');

  const notes = formatReleaseNotes({
    changelogSection: section,
    commit: 'efd1d3192aeea3f013245628feab7b51e717e15c',
    hexChecksums: {
      odgn_ecs: 'hex1',
      odgn_ecs_sqlite: 'hex2'
    },
    northTalkHexVersion: '0.7.0',
    northTalkTsVersion: '0.20.0',
    npmShas: {
      '@odgn/ecs': 'sha1',
      '@odgn/ecs-sqlite': 'sha2',
      '@odgn/ecs-talk': 'sha3',
      '@odgn/edl-tools': 'sha4',
      '@odgn/ecs-talk-tools': 'sha5'
    },
    publishRunUrl: 'https://example.com/runs/1',
    tag: 'v0.4.0',
    vsixSha: 'vsixsha'
  });
  expect(notes).toContain('`efd1d31`');
  expect(notes).toContain('SHA-256 `sha1`');
  expect(notes).toContain('SHA-256 `sha5`');
  expect(notes).toContain('checksum `hex2`');
  expect(notes).toContain('`edl-vscode-0.4.0.vsix`');
  expect(notes).toContain('SHA-256 `vsixsha`');
  expect(notes).toContain('`@northtalk/ts` 0.20.0');
  expect(notes).toContain('https://hex.pm/packages/north_talk/0.7.0');
  expect(notes).toContain('### Added\n\n- feat A');
});
