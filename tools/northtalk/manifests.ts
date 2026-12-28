import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  cpSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const root = resolve(import.meta.dir, '../..');
const generator = join(root, 'impl/ts/ecs-talk-tools/src/cli.ts');

// The CLI is private to NorthTalk's workspace. Review the source revision
// alongside adapter upgrades before executing it in CI.
const revision = 'e78046dfc8d16c372872d28a815fe5c066753aeb';

const frame = (method: string, params: unknown, id?: number) => {
  const body = JSON.stringify({ jsonrpc: '2.0', method, params, id });
  return `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`;
};

const completions = (cli: string, cwd: string, manifest: string) => {
  const uri = pathToFileURL(join(cwd, 'inspect.talk')).href;
  const source = readFileSync(join(cwd, 'inspect.talk'), 'utf8');
  const text = source.replace('position', '');
  const line = text.split('\n').findIndex(s => s.includes(' of me'));
  const character = text.split('\n')[line]!.indexOf(' of me');
  const input = [
    frame(
      'initialize',
      {
        capabilities: {},
        rootUri: pathToFileURL(cwd).href,
        initializationOptions: { manifest }
      },
      1
    ),
    frame('initialized', {}),
    frame('textDocument/didOpen', {
      textDocument: { uri, languageId: 'northtalk', version: 1, text }
    }),
    frame(
      'textDocument/completion',
      { textDocument: { uri }, position: { line, character } },
      2
    ),
    frame('shutdown', null, 3),
    frame('exit', null)
  ].join('');
  const output = execFileSync('bun', [cli, 'lsp'], {
    cwd,
    input,
    encoding: 'utf8',
    timeout: 15000
  });
  const replies = output
    .split(/Content-Length: \d+\r\n\r\n/i)
    .filter(Boolean)
    .map(body => JSON.parse(body));
  const reply = replies.find(r => r.id === 2);
  assert.ok(Array.isArray(reply?.result), output);
  return reply.result.map((item: { label: string }) => item.label) as string[];
};

const exercise = (cli: string, cwd: string) => {
  cpSync(join(root, 'examples/manifests'), cwd, { recursive: true });
  const generate = (entry = 'world.edl', ...args: string[]) =>
    execFileSync(
      'bun',
      [
        generator,
        'manifest',
        entry,
        '--strict',
        '--messages',
        'messages.json',
        '--no-config',
        '--out',
        'out',
        ...args
      ],
      { cwd }
    );
  const lint = (owner: string, file: string, property?: string) => {
    const advice = execFileSync(
      'bun',
      [cli, 'lint', '--manifest', `out/${owner}.talk-manifest.json`, file],
      { cwd, encoding: 'utf8' }
    ).trim();
    console.log(`${owner}: ${advice || 'clean'}`);
    assert.equal(
      advice,
      property
        ? `${file}:2:14: warning [unknown-property] The Host Manifest's receiver has no property ${property}.`
        : '',
      owner
    );
  };
  generate();
  lint('atom-gate', 'shared.talk');
  lint('atom-chest', 'shared.talk', 'position');
  lint('entity-north', 'inspect.talk');
  const inspect = readFileSync(join(cwd, 'inspect.talk'), 'utf8');
  writeFileSync(join(cwd, 'typo.talk'), inspect.replace('position', 'positon'));
  lint('entity-north', 'typo.talk', 'positon');

  const complete = () =>
    completions(cli, cwd, 'out/entity-north.talk-manifest.json');
  const before = complete();
  assert.ok(
    before.includes('position') && !before.includes('colour'),
    JSON.stringify(before)
  );
  const world = join(cwd, 'world.edl');
  writeFileSync(
    world,
    readFileSync(world, 'utf8').replace(
      'position { x: 5 }',
      'colour { name: "red" }'
    )
  );
  generate();
  const after = complete();
  assert.ok(
    after.includes('colour') && !after.includes('position'),
    JSON.stringify(after)
  );
  console.log('entity-north completion', before, '->', after);

  // Exercise both declaring Atoms in the shared adapter corpus as well.
  const corpus = join(root, 'corpus/manifests');
  writeFileSync(
    join(cwd, 'messages.json'),
    JSON.stringify({
      version: 1,
      messages: JSON.parse(readFileSync(join(corpus, 'messages.json'), 'utf8'))
    })
  );
  generate(
    join(corpus, 'world.edl'),
    '--catalogue',
    join(corpus, 'components.json')
  );
  lint('atom-gate', 'shared.talk');
  lint('atom-chest', 'shared.talk', 'position');
};

export const checkManifests = (commit: string | undefined) => {
  assert.equal(
    commit,
    revision,
    'Update the reviewed NorthTalk CLI revision alongside the adapter pins'
  );
  const guide = readFileSync(
    join(root, 'examples/manifests/README.md'),
    'utf8'
  );
  assert.deepEqual(
    guide.match(/\b[0-9a-f]{40}\b/g),
    [revision, revision],
    'Update the example checkout and extension link with the NorthTalk pin'
  );
  // Git hooks export repository settings that take precedence over cwd.
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'))
  );
  const dir = mkdtempSync(join(tmpdir(), 'ecs-northtalk-'));
  try {
    const cwd = join(dir, 'north');
    execFileSync('git', ['init', '-q', cwd], { env });
    execFileSync(
      'git',
      [
        'fetch',
        '--depth=1',
        'https://github.com/odogono/odgn-talk.git',
        revision
      ],
      { cwd, env }
    );
    execFileSync('git', ['checkout', '-q', revision], { cwd, env });
    execFileSync(
      'bun',
      [
        'install',
        '--frozen-lockfile',
        '--ignore-scripts',
        '--filter',
        '@northtalk/cli'
      ],
      { cwd, env }
    );
    exercise(join(cwd, 'tooling/cli/src/main.ts'), join(dir, 'example'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};
