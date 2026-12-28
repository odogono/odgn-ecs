import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, expect, test } from 'bun:test';

const cli = join(import.meta.dir, '../cli.ts');
const corpus = join(import.meta.dir, '../../../../../corpus/manifests');
const read = (file: string) => readFileSync(file, 'utf8');
const defs = 'def script {src: string not null}';
const gate = 'atom gate {script {src: "shared.talk"}}';
const chest = 'atom chest {script {src: "shared.talk"}}';
const filename = 'atom-gate.talk-manifest.json';
let dir: string;
const local = (name: string) => join(dir, name);
const output = (name: string) => local('out/' + name);
const write = (name: string, text: string) => writeFileSync(local(name), text);
const world = (body: string) => write('world.edl', defs + '\n' + body);
const run = (...args: string[]) => {
  const { exitCode, stderr, stdout } = Bun.spawnSync(
    [process.execPath, cli, ...args],
    { cwd: dir, stderr: 'pipe', stdout: 'pipe' }
  );
  return { code: exitCode, err: stderr.toString(), out: stdout.toString() };
};
const generate = (...args: string[]) =>
  run('manifest', 'world.edl', '--out', 'out', ...args);
const snapshot = () =>
  readdirSync(local('out'))
    .sort()
    .map(name => [name, statSync(output(name)).mtimeMs, read(output(name))]);
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ecs-talk-'));
  world(gate);
});
afterEach(() => rmSync(dir, { force: true, recursive: true }));

test('explicit entry and nearest project use project-relative roots and catalogue', () => {
  mkdirSync(local('game/levels'), { recursive: true });
  write('edl.json', 'broken');
  write(
    'game/edl.json',
    JSON.stringify({
      catalogue: '../catalogue.json',
      entries: ['unrelated.edl'],
      roots: { shared: '../common' }
    })
  );
  mkdirSync(local('common'));
  write('catalogue.json', read(join(corpus, 'components.json')));
  write('common/base.edl', 'atom base { position {x: 1} }');
  write(
    'game/levels/scene.edl',
    defs +
      '\ninclude "shared:base.edl"\nentity north: base {}\ninclude "shared:edit.edl"'
  );
  write('common/edit.edl', 'override north { script {src: "north.talk"} }');
  write(
    'host.json',
    JSON.stringify({
      messages: [{ name: 'open', receivers: ['entity'] }],
      version: 1
    })
  );
  const args = [
    'manifest',
    'game/levels/scene.edl',
    '--out=out',
    '--strict',
    '--messages',
    'host.json',
    '--world-access',
    'none'
  ];
  expect(run(...args).code).toBe(0);
  const file = 'entity-north.talk-manifest.json';
  expect(JSON.parse(read(output('index.json')))).toEqual({
    bindings: [
      {
        manifest: file,
        owner: { kind: 'entity', name: 'north' },
        src: '../../common/north.talk'
      }
    ],
    version: 1
  });
  const data = JSON.parse(read(output(file)));
  expect(data.messages[0].receivers).toEqual(['receiver']);
  expect(data.grants.map((g: { name: string }) => g.name)).toEqual(['clock']);
  expect(
    data.objectKinds.at(-1).props.map((p: { name: string }) => p.name)
  ).toContain('position');
  expect(run(...args, '--check').code).toBe(0);
  expect(run(...args, '--no-config').code).toBe(2);
});

test('explicit project and working-directory overrides', () => {
  write(
    'project.json',
    JSON.stringify({ catalogue: 'missing', roots: { shared: 'missing' } })
  );
  write('other.edl', gate);
  write('world.edl', defs + ' include "shared:other.edl"');
  const args = [
    '--catalogue',
    join(corpus, 'components.json'),
    '--root',
    'unused=unused',
    '--root=shared=.'
  ];
  expect(generate('--project', 'project.json', ...args).code).toBe(0);
  write('edl.json', 'broken');
  expect(generate('--no-config', ...args, '--check').code).toBe(0);
  expect(generate('-c', 'project.json', ...args, '--check').code).toBe(0);
});

test('read-only drift detection and safe regeneration of a shared source', () => {
  world(gate + ' ' + chest);
  expect(generate('--check').code).toBe(1);
  expect(existsSync(local('out'))).toBe(false);
  expect(generate().code).toBe(0);
  expect(read(output('index.json'))).not.toContain(dir);
  expect(JSON.parse(read(output('index.json'))).bindings).toHaveLength(2);
  write('out/atom-untracked.talk-manifest.json', 'preserve');
  write('out/' + filename, 'edited');
  world(gate + ' entity {script {src:"new.talk"}}');
  const before = snapshot();
  const result = generate('--check');
  expect(result.code).toBe(1);
  for (const item of [
    'changed ' + filename,
    'missing anonymous-0.talk-manifest.json',
    'obsolete atom-chest.talk-manifest.json',
    'changed index.json'
  ]) {
    expect(result.err).toContain(item);
  }
  expect(snapshot()).toEqual(before);
  expect(generate().code).toBe(0);
  expect(existsSync(output('atom-chest.talk-manifest.json'))).toBe(false);
  expect(read(output('atom-untracked.talk-manifest.json'))).toBe('preserve');
  expect(generate('--check').code).toBe(0);
  const after = snapshot();
  expect(generate().code).toBe(0);
  expect(snapshot()).toEqual(after);
  world('');
  expect(generate().code).toBe(0);
  expect(JSON.parse(read(output('index.json'))).bindings).toEqual([]);
  expect(readdirSync(local('out')).sort()).toEqual([
    'atom-untracked.talk-manifest.json',
    'index.json'
  ]);
});

test('owner filenames distinguish case, escape paths and limit long names', () => {
  const names = ['gate', 'Gate', '~47ate', '../../x', '🗝', 'x'.repeat(300)];
  world(names.map(n => `atom "${n}" {script {src: "x"}}`).join('\n'));
  expect(generate().code).toBe(0);
  const files = readdirSync(local('out'));
  expect(new Set(files.map(n => n.toLowerCase())).size).toBe(names.length + 1);
  for (const file of files) {
    expect(file).toMatch(/^[\d._a-z~-]+$/);
    expect(file.length).toBeLessThan(256);
  }
  expect(generate('--check').code).toBe(0);
});

test('invalid inputs leave existing outputs untouched and explain failures', () => {
  expect(generate().code).toBe(0);
  const before = snapshot();
  for (const [input, reason] of [
    ['{"version":2,"messages":[]}', 'unsupported version 2'],
    ['{"version":1,"version":1,"messages":[]}', 'duplicate'],
    ['{"version":1,"messages":[],"extra":1}', 'expected only'],
    [
      '{"version":1,"messages":[{"name":"go","receivers":["bad"]}]}',
      'invalid_message'
    ]
  ] as const) {
    write('messages.json', input);
    const result = generate('--strict', '--messages', 'messages.json');
    expect(result.code).toBe(2);
    expect(result.err).toContain('messages.json');
    expect(result.err).toContain(reason);
  }
  const catalogue = JSON.parse(read(join(corpus, 'components.json')));
  write('bad.json', JSON.stringify({ ...catalogue, unknown: true }));
  expect(generate('--catalogue', 'bad.json').err).toContain('unknown field');
  world(gate + ' entity bad {missing {}}');
  const result = generate('--strict');
  expect(result.code).toBe(2);
  expect(result.err).toContain('world.edl:2:');
  expect(result.err).toContain('entity "bad"');
  write('world.edl', 'entity broken {');
  write('messages.json', '{"version":5}');
  const errors = generate(
    '--messages',
    'messages.json',
    '--catalogue',
    'bad.json'
  );
  expect(errors.code).toBe(2);
  for (const file of ['world.edl', 'messages.json', 'bad.json']) {
    expect(errors.err).toContain(file);
  }
  expect(snapshot()).toEqual(before);
});

test('reject forged, duplicate and unsupported indexes before any writes', () => {
  expect(generate().code).toBe(0);
  const {
    bindings: [binding]
  } = JSON.parse(read(output('index.json')));
  write('outside', 'keep');
  world(chest);
  for (const index of [
    { bindings: [], version: 2 },
    { bindings: [binding, binding], version: 1 },
    { bindings: [{ ...binding, manifest: '../outside' }], version: 1 },
    { bindings: [{ ...binding, manifest: 'notes.txt' }], version: 1 }
  ]) {
    write('out/index.json', JSON.stringify(index));
    const before = snapshot();
    expect(generate().code).toBe(2);
    expect(generate('--check').code).toBe(2);
    expect(snapshot()).toEqual(before);
    expect(read(local('outside'))).toBe('keep');
  }
});

test('refuse unowned collisions, output symlinks and stale links', () => {
  mkdirSync(local('out'));
  write('out/' + filename, 'mine');
  expect(generate('--check').code).toBe(2);
  expect(generate().code).toBe(2);
  expect(read(output(filename))).toBe('mine');
  unlinkSync(output(filename));
  expect(generate().code).toBe(0);
  write('outside', 'keep');
  unlinkSync(output(filename));
  symlinkSync(local('outside'), output(filename));
  expect(generate('--check').code).toBe(2);
  world(chest);
  expect(generate().code).toBe(2);
  expect(existsSync(output('atom-chest.talk-manifest.json'))).toBe(false);
  expect(read(local('outside'))).toBe('keep');
  unlinkSync(output('index.json'));
  symlinkSync(local('outside'), output('index.json'));
  expect(generate().code).toBe(2);
  symlinkSync(local('out'), local('link'));
  expect(run('manifest', 'world.edl', '--out', 'link').code).toBe(2);
});

test('one explicit entry and output are required', () => {
  expect(run('--help').out).toContain('ecs-talk manifest');
  for (const args of [
    [],
    ['manifest', 'world.edl'],
    ['manifest', '--out', 'out'],
    ['manifest', 'a', 'b', '--out', 'out']
  ]) {
    expect(run(...args).code).toBe(2);
  }
  for (const args of [
    ['--project', 'x', '--no-config'],
    ['--out', 'z'],
    ['--root', 'x=.'],
    ['--world-access', 'bogus'],
    ['--unknown']
  ]) {
    expect(generate(...args).code).toBe(2);
  }
  expect(existsSync(local('out'))).toBe(false);
});

test('directory aliases give the same entry-relative Script paths', () => {
  mkdirSync(local('common'));
  symlinkSync(dir, local('alias'));
  symlinkSync(local('common'), local('root-link'));
  write('common/base.edl', gate);
  world('include "shared:base.edl"');
  expect(
    run(
      'manifest',
      local('alias/world.edl'),
      '--out',
      'out',
      '--root',
      'shared=common'
    ).code
  ).toBe(0);
  expect(JSON.parse(read(output('index.json'))).bindings[0].src).toBe(
    'common/shared.talk'
  );
  expect(generate('--root', 'shared=root-link', '--check').code).toBe(0);
});

test('input failures preserve independent semantic diagnostics without writing', () => {
  write('world.edl', 'entity broken {');
  write(
    'messages.json',
    '{"version":1,"messages":[{"name":"go","receivers":["bad"]},{"name":"go"}]}'
  );
  const invalid = generate('--messages', 'messages.json');
  expect(invalid.code).toBe(2);
  expect(invalid.err).toContain('world.edl');
  expect(invalid.err).toContain('Invalid receiver');
  expect(invalid.err).toContain('Duplicate selector');
  world('entity bad {missing {}}');
  write('messages.json', '{"version":2,"messages":[]}');
  const unsupported = generate('--messages', 'messages.json');
  expect(unsupported.code).toBe(2);
  expect(unsupported.err).toContain('unsupported version 2');
  expect(unsupported.err).toContain('missing_definition');
  writeFileSync(local('bad.json'), Buffer.from([0xff]));
  const unreadable = generate('--catalogue', 'bad.json');
  expect(unreadable.code).toBe(2);
  expect(unreadable.err).toMatch(/utf-?8/i);
  expect(unreadable.err).not.toContain('missing_definition');
  expect(existsSync(local('out'))).toBe(false);
});

test('matching bytes never authorize adoption of an unindexed manifest', () => {
  expect(generate().code).toBe(0);
  const original = read(output(filename));
  write('out/index.json', '{"version":1,"bindings":[]}');
  const before = snapshot();
  expect(generate('--check').code).toBe(2);
  expect(generate().code).toBe(2);
  expect(snapshot()).toEqual(before);
  world('');
  expect(generate().code).toBe(0);
  expect(read(output(filename))).toBe(original);
});
