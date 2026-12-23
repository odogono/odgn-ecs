#!/usr/bin/env bun
/* eslint-disable no-console */
// Rehearses the release of all seven libraries and the VS Code extension
// without publishing anything (docs/release.md). On a clean checkout it:
//
//   1. checks the versions agree, and with --tag that they are the tag's;
//   2. runs `bun run check` and the NorthTalk pins;
//   3. packs the four npm packages, installs the very tarballs outside the
//      workspace and uses them (tools/pack/verify.ts), and runs
//      `npm publish --dry-run` on each;
//   4. builds the `edl-vscode` `.vsix` package and verifies its contents
//      and bundled language server;
//   5. builds both Hex packages in release mode;
//   6. installs the Elixir release from a throwaway Hex registry and Git
//      mirror in clean projects (tools/elixir/rehearse.sh);
//   7. checks no name and version is on npm or Hex yet;
//
// then writes a report, with the candidate commit and each artifact's
// SHA-256, to <out>/rehearsal.md, and keeps the artifacts beside it. <out>
// must be new, empty or hold only an earlier rehearsal's files of this
// version, which are replaced; anything else stops it before it starts
// (tools/release/output-directory.ts).
//
//   bun tools/release/rehearse.ts [--tag v0.1.0] [--out dist/release]
//   ... --allow-published   on a rerun after a partial publication
//
// It needs Bun, Node's npm, Mix, Git, OpenSSL, Playwright's Chromium and the
// network, and no credentials: it never logs in to a registry.
import { spawnSync } from 'node:child_process';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';

import { PACKAGES, STAGE_ROOT, tarballName } from '../pack/pack';
import { OutputRefusal, planOutput, prepareOutput } from './output-directory';
import { MANIFESTS, versionOf, vsixFileName } from './versions';

const ROOT = resolve(import.meta.dir, '../..');
const HEX = ['odgn_ecs', 'odgn_ecs_sqlite'] as const;
const GIT = ['odgn_ecs_talk'] as const;

const { values } = parseArgs({
  options: {
    'allow-published': { type: 'boolean' },
    out: { type: 'string' },
    tag: { type: 'string' }
  }
});

type Step = { name: string; ok: boolean; seconds: number };
const steps: Step[] = [];

const run = (
  name: string,
  cmd: string[],
  { cwd = ROOT, env = {} }: { cwd?: string; env?: Record<string, string> } = {}
) => {
  console.log(`\n== ${name}: ${cmd.join(' ')}`);
  const start = performance.now();
  const r = spawnSync(cmd[0]!, cmd.slice(1), {
    cwd,
    env: { ...process.env, ...env },
    stdio: 'inherit'
  });
  const step = {
    name,
    ok: r.status === 0,
    seconds: Math.round((performance.now() - start) / 1000)
  };
  steps.push(step);
  if (!step.ok) {
    finish(`${name} failed`);
  }
};

const capture = (cmd: string[], cwd = ROOT) => {
  const r = spawnSync(cmd[0]!, cmd.slice(1), { cwd, encoding: 'utf8' });
  return { ok: r.status === 0, out: `${r.stdout}${r.stderr}`.trim() };
};

const sha256 = (path: string) =>
  new Bun.CryptoHasher('sha256').update(readFileSync(path)).digest('hex');

type Artifact = {
  file: string;
  name: string;
  registry: string;
  sha256: string;
  size: number;
};
const artifacts: Artifact[] = [];
const unpublished: string[] = [];

const commit = capture(['git', 'rev-parse', 'HEAD']).out;
const version = versionOf(
  MANIFESTS[0],
  readFileSync(join(ROOT, MANIFESTS[0]), 'utf8')
)!;

const finish = (failure?: string): never => {
  const lines = [
    `# Release rehearsal: ${version}`,
    '',
    `- **Candidate:** \`${commit}\``,
    `- **Tag:** ${values.tag ? `\`${values.tag}\`` : 'none given'}`,
    `- **When:** ${new Date().toISOString()}`,
    `- **Bun:** ${Bun.version}; **npm:** ${capture(['npm', '--version']).out}; **Elixir:** ${
      capture(['elixir', '--short-version']).out
    }`,
    `- **Result:** ${failure ? `FAILED: ${failure}` : 'passed. Nothing was published.'}`,
    '',
    '## Steps',
    '',
    '| Step | Result | Seconds |',
    '| --- | --- | --- |',
    ...steps.map(
      s => `| ${s.name} | ${s.ok ? 'passed' : 'FAILED'} | ${s.seconds} |`
    ),
    '',
    '## Artifacts',
    '',
    '| Package | Registry | File | Bytes | SHA-256 |',
    '| --- | --- | --- | --- | --- |',
    ...artifacts.map(
      a =>
        `| ${a.name} | ${a.registry} | \`${a.file}\` | ${a.size} | \`${a.sha256}\` |`
    ),
    ...GIT.map(
      app =>
        `| ${app} | Git | \`impl/elixir/${app}\` at \`v${version}\` | | the tag's commit, \`${commit}\` |`
    ),
    '',
    '## Not yet published',
    '',
    ...(unpublished.length > 0
      ? unpublished.map(u => `- ${u}`)
      : ['- not checked']),
    ''
  ];
  writeFileSync(join(out, 'rehearsal.md'), lines.join('\n'));
  console.log(
    `\nrelease rehearsal: ${failure ? `FAILED: ${failure}` : 'passed'}`
  );
  console.log(`report: ${join(out, 'rehearsal.md')}`);
  process.exit(failure ? 1 : 0);
};

// Nothing is written, not even the report, until the checkout is clean and
// the output directory holds nothing but an earlier rehearsal's files
const status = capture(['git', 'status', '--porcelain']);
if (!status.ok || status.out !== '') {
  console.error(
    status.ok
      ? 'release rehearsal: the checkout has uncommitted changes; the rehearsal uses HEAD'
      : `release rehearsal: can't read the checkout's status: ${status.out}`
  );
  process.exit(1);
}
let plan;
try {
  plan = planOutput(
    values.out ?? join(ROOT, 'dist/release'),
    [
      'rehearsal.md',
      ...PACKAGES.map(p => `npm/${tarballName(p.name, version)}`),
      `vscode/${vsixFileName(version)}`,
      ...HEX.map(app => `hex/${app}-${version}.tar`)
    ],
    { checkout: ROOT, protect: [STAGE_ROOT] }
  );
} catch (error) {
  if (!(error instanceof OutputRefusal)) {
    throw error;
  }
  console.error(`release rehearsal: ${error.message}`);
  process.exit(1);
}
prepareOutput(plan);
const out = plan.root;

// -- 1. Versions --------------------------------------------------------------------

run('versions', [
  'bun',
  'tools/release/versions.ts',
  ...(values.tag ? ['--tag', values.tag] : [])
]);

// -- 2. Checks -------------------------------------------------------------------------

run('check', ['bun', 'run', 'check']);
run('NorthTalk pins', ['bun', 'run', 'check:northtalk']);

// -- 3. npm ----------------------------------------------------------------------------

const npm = join(out, 'npm');
run('pack', ['bun', 'tools/pack/pack.ts', npm]);
run('packed packages, installed and used', [
  'bun',
  'tools/pack/verify.ts',
  npm
]);
for (const file of readdirSync(npm)
  .filter(f => f.endsWith('.tgz'))
  .sort()) {
  const path = join(npm, file);
  const name =
    PACKAGES.find(p => file === tarballName(p.name, version))?.name ?? file;
  artifacts.push({
    file: `npm/${file}`,
    name,
    registry: 'npm',
    sha256: sha256(path),
    size: readFileSync(path).length
  });
  run(`npm publish --dry-run ${name}`, ['npm', 'publish', '--dry-run', path]);
}

// -- 3b. VS Code extension (.vsix) -----------------------------------------------------

const vsixFile = vsixFileName(version);
const vsixPath = join(out, 'vscode', vsixFile);
run('pack vsix', [
  'bun',
  'impl/ts/edl-vscode/scripts/package-vsix.ts',
  vsixPath
]);
run('verify vsix', [
  'bun',
  'impl/ts/edl-vscode/scripts/verify-vsix.ts',
  vsixPath
]);
artifacts.push({
  file: `vscode/${vsixFile}`,
  name: 'edl-vscode',
  registry: 'GitHub Release',
  sha256: sha256(vsixPath),
  size: readFileSync(vsixPath).length
});

// -- 4. Hex ----------------------------------------------------------------------------

const hex = join(out, 'hex');
for (const app of HEX) {
  const tarball = join(hex, `${app}-${version}.tar`);
  run(`hex.build ${app}`, ['mix', 'hex.build', '--output', tarball], {
    cwd: join(ROOT, 'impl/elixir', app),
    env: { ODGN_ECS_DEPS: 'release' }
  });
  artifacts.push({
    file: `hex/${basename(tarball)}`,
    name: app,
    registry: 'Hex',
    sha256: sha256(tarball),
    size: readFileSync(tarball).length
  });
}

// -- 5. The Elixir release, installed ------------------------------------------------

run(
  'Elixir release installed from a throwaway Hex and Git mirror',
  ['sh', 'tools/elixir/rehearse.sh'],
  { env: { REHEARSAL_HEX_DIR: hex } }
);

// -- 6. Not on the registries yet ------------------------------------------------------

/**
 * What a registry holds at `url`: its JSON on 200, undefined on 404. Any
 * other answer, such as 429 or a 5xx, stops the rehearsal, since it can't
 * tell what is published.
 */
const lookup = async (
  url: string
): Promise<Record<string, unknown> | undefined> => {
  const r = await fetch(url, { headers: { Accept: 'application/json' } });
  if (r.status === 404) {
    return undefined;
  }
  if (r.status !== 200) {
    return finish(
      `${url} answered HTTP ${r.status}, so what is published is unknown`
    );
  }
  return (await r.json()) as Record<string, unknown>;
};
const holders = (people: unknown, key: string) =>
  Array.isArray(people)
    ? people.map(p => String((p as Record<string, unknown>)[key])).join(', ')
    : 'unknown';
let taken = false;
// A name someone holds is reported with its holders, to check they are us;
// the release's version must not be published under it
for (const { name } of PACKAGES) {
  const pkg = await lookup(`https://registry.npmjs.org/${name}`);
  const published = Boolean(
    (pkg?.versions as Record<string, unknown> | undefined)?.[version]
  );
  unpublished.push(
    `npm \`${name}\`: ${
      pkg
        ? `the name is held by ${holders(pkg.maintainers, 'name')}`
        : 'the name is free'
    }; ${version} is ${published ? 'ALREADY PUBLISHED' : 'not published'}`
  );
  taken ||= published;
}
for (const app of [...HEX, ...GIT]) {
  const pkg = await lookup(`https://hex.pm/api/packages/${app}`);
  const published = Boolean(
    (pkg?.releases as { version: string }[] | undefined)?.some(
      r => r.version === version
    )
  );
  const released = (HEX as readonly string[]).includes(app);
  unpublished.push(
    `Hex \`${app}\`: ${
      pkg
        ? `the name is held by ${holders(pkg.owners, 'username')}`
        : 'the name is free'
    }${released ? `; ${version} is ${published ? 'ALREADY PUBLISHED' : 'not published'}` : ', released by Git for now'}`
  );
  taken ||= released && published;
}
// Rehearsing a tag, the tag is pushed, and must be the commit rehearsed.
// Rehearsing a candidate, no release tag may exist yet
const listed = capture([
  'git',
  'ls-remote',
  '--tags',
  'origin',
  `refs/tags/v${version}`,
  `refs/tags/v${version}^{}`
]);
if (!listed.ok) {
  finish(`can't read origin's tags: ${listed.out}`);
}
const remote = listed.out;
const refs = new Map(
  remote
    .split('\n')
    .filter(Boolean)
    .map(line => line.split('\t').reverse() as [string, string])
);
const tagCommit =
  refs.get(`refs/tags/v${version}^{}`) ?? refs.get(`refs/tags/v${version}`);
if (values.tag) {
  const ok = tagCommit === commit;
  unpublished.push(
    `Git tag \`v${version}\` on origin: ${
      ok
        ? 'at the candidate'
        : `at ${tagCommit ?? 'nothing'}, NOT the candidate`
    }`
  );
  steps.push({ name: 'the tag is the candidate', ok, seconds: 0 });
  if (!ok) {
    finish(`v${version} on origin isn't ${commit}`);
  }
} else {
  unpublished.push(
    `Git tag \`v${version}\` on origin: ${tagCommit ? 'ALREADY PUSHED' : 'not pushed'}`
  );
  taken ||= tagCommit !== undefined;
}

// A rerun after a partial publication allows what is already published
const allowed = values['allow-published'] === true;
steps.push({
  name: allowed ? 'published so far (allowed)' : 'nothing published yet',
  ok: allowed || !taken,
  seconds: 0
});
finish(
  taken && !allowed ? `${version} is already published somewhere` : undefined
);
