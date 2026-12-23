#!/usr/bin/env bun
// Builds the GitHub Release notes for a published tag from CHANGELOG.md,
// the checked npm tarballs, Hex release checksums, and the NorthTalk pins.
//
//   bun tools/release/notes.ts --tag v0.4.0 --artifacts release [--out notes.md]
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';

import { STORAGE_FORMAT } from '../../impl/ts/ecs/src/store/format';
import { readNorthTalkPins } from '../northtalk/pins';
import { tarballName } from '../pack/pack';
import { vsixFileName } from './versions';

const ROOT = resolve(import.meta.dir, '../..');

/** Extracts the body under `## <version>` from CHANGELOG.md, without the heading */
export const extractChangelogSection = (
  changelog: string,
  version: string
): string => {
  const escaped = version.replaceAll('.', String.raw`\.`);
  const heading = new RegExp(String.raw`^## ${escaped}(?:\s.*)?$`, 'm');
  const match = heading.exec(changelog);
  if (!match) {
    throw new Error(`CHANGELOG.md has no "## ${version}" section`);
  }
  const after = changelog.slice(match.index + match[0].length);
  const next = /^## /m.exec(after);
  return (next ? after.slice(0, next.index) : after).trim();
};

export type ReleaseNotesInput = {
  changelogSection: string;
  commit: string;
  hexChecksums: Readonly<Record<string, string>>;
  northTalkHexVersion: string;
  northTalkTsVersion: string;
  npmShas: Readonly<Record<string, string>>;
  publishRunUrl?: string;
  storageFormat?: number;
  tag: string;
  vsixSha?: string;
};

/** Renders the GitHub Release body for `tag` */
export const formatReleaseNotes = ({
  changelogSection,
  commit,
  hexChecksums,
  northTalkHexVersion,
  northTalkTsVersion,
  npmShas,
  publishRunUrl,
  storageFormat = STORAGE_FORMAT,
  tag,
  vsixSha
}: ReleaseNotesInput): string => {
  const version = tag.replace(/^v/, '');
  const shortCommit = commit.slice(0, 7);
  const publishLink = publishRunUrl
    ? `[\`published\` job](${publishRunUrl})`
    : '`published` job';
  const vsixRows = vsixSha
    ? [
        `| \`${vsixFileName(version)}\` | GitHub Release asset (VS Code / Cursor) | SHA-256 \`${vsixSha}\` |`
      ]
    : [];
  return [
    `All seven libraries are released together as ${version}, from [\`${shortCommit}\`](https://github.com/odogono/odgn-ecs/commit/${commit}).`,
    '',
    `World files use **storage format ${storageFormat}** ([ADR 0002](https://github.com/odogono/odgn-ecs/blob/${tag}/docs/adr/0002-the-storage-format-is-versioned-apart-from-the-packages.md)).`,
    '',
    '| Library | From | Checked |',
    '| --- | --- | --- |',
    `| \`@odgn/ecs\` | npm, with provenance | SHA-256 \`${npmShas['@odgn/ecs']}\` |`,
    `| \`@odgn/ecs-sqlite\` | npm, with provenance | SHA-256 \`${npmShas['@odgn/ecs-sqlite']}\` |`,
    `| \`@odgn/ecs-talk\` | npm, with provenance | SHA-256 \`${npmShas['@odgn/ecs-talk']}\` |`,
    `| \`@odgn/edl-tools\` | npm, with provenance | SHA-256 \`${npmShas['@odgn/edl-tools']}\` |`,
    `| \`odgn_ecs\` | Hex | checksum \`${hexChecksums.odgn_ecs}\` |`,
    `| \`odgn_ecs_sqlite\` | Hex | checksum \`${hexChecksums.odgn_ecs_sqlite}\` |`,
    `| \`odgn_ecs_talk\` | Git, this tag, \`subdir: "impl/elixir/odgn_ecs_talk"\` | locked at \`${shortCommit}\` |`,
    ...vsixRows,
    '',
    `**NorthTalk pairing:** \`@northtalk/ts\` ${northTalkTsVersion} and \`north_talk\` [${northTalkHexVersion}](https://hex.pm/packages/north_talk/${northTalkHexVersion}).`,
    '',
    '```jsonc',
    '// package.json: add @odgn/ecs-sqlite, @odgn/ecs-talk and @odgn/edl-tools only if you use them',
    `"@odgn/ecs": "${version}", "@odgn/ecs-sqlite": "${version}", "@odgn/ecs-talk": "${version}", "@odgn/edl-tools": "${version}"`,
    '```',
    '',
    '```elixir',
    '# mix.exs: add odgn_ecs_sqlite and odgn_ecs_talk only if you use them',
    `{:odgn_ecs, "~> ${version}"},`,
    `{:odgn_ecs_sqlite, "~> ${version}"},`,
    `{:odgn_ecs_talk, git: "https://github.com/odogono/odgn-ecs.git", tag: "${tag}", subdir: "impl/elixir/odgn_ecs_talk"}`,
    '```',
    '',
    `Publish's ${publishLink} installed and verified all seven packages from the public registries.`,
    '',
    changelogSection,
    ''
  ].join('\n');
};

const sha256File = (path: string) =>
  createHash('sha256').update(readFileSync(path)).digest('hex');

const fetchHexChecksum = async (pkg: string, version: string) => {
  const response = await fetch(
    `https://hex.pm/api/packages/${pkg}/releases/${version}`
  );
  if (!response.ok) {
    throw new Error(`hex.pm ${pkg} ${version}: ${response.status}`);
  }
  const data = (await response.json()) as { checksum?: string };
  if (!data.checksum) {
    throw new Error(`hex.pm ${pkg} ${version}: missing checksum`);
  }
  return data.checksum;
};

if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      artifacts: { type: 'string' },
      commit: { type: 'string' },
      out: { type: 'string' },
      'run-url': { type: 'string' },
      tag: { type: 'string' }
    }
  });
  const tag = values.tag;
  const artifacts = values.artifacts;
  if (!tag || !artifacts) {
    console.error(
      'usage: bun tools/release/notes.ts --tag v<version> --artifacts <dir> [--commit <sha>] [--run-url <url>] [--out <file>]'
    );
    process.exit(1);
  }
  const version = tag.replace(/^v/, '');
  let commit = values.commit;
  if (!commit) {
    const rev = Bun.spawnSync(['git', 'rev-parse', `${tag}^{commit}`], {
      cwd: ROOT,
      stderr: 'pipe',
      stdout: 'pipe'
    });
    if (rev.exitCode !== 0) {
      throw new Error(
        `git rev-parse ${tag}^{commit} failed: ${rev.stderr.toString().trim()}`
      );
    }
    commit = rev.stdout.toString().trim();
  }

  const npmNames = [
    '@odgn/ecs',
    '@odgn/ecs-sqlite',
    '@odgn/ecs-talk',
    '@odgn/edl-tools'
  ] as const;
  const npmShas = Object.fromEntries(
    npmNames.map(name => [
      name,
      sha256File(join(artifacts, 'npm', tarballName(name, version)))
    ])
  );
  const hexChecksums = {
    odgn_ecs: await fetchHexChecksum('odgn_ecs', version),
    odgn_ecs_sqlite: await fetchHexChecksum('odgn_ecs_sqlite', version)
  };
  const { northTalkHexVersion, northTalkTsVersion } = readNorthTalkPins(ROOT);
  const changelogSection = extractChangelogSection(
    readFileSync(join(ROOT, 'CHANGELOG.md'), 'utf8'),
    version
  );
  const vsixPath = join(artifacts, 'vscode', vsixFileName(version));
  const vsixSha = existsSync(vsixPath) ? sha256File(vsixPath) : undefined;
  const body = formatReleaseNotes({
    changelogSection,
    commit,
    hexChecksums,
    northTalkHexVersion,
    northTalkTsVersion,
    npmShas,
    publishRunUrl: values['run-url'],
    tag,
    vsixSha
  });
  if (values.out) {
    writeFileSync(values.out, body);
  } else {
    process.stdout.write(body);
  }
}
