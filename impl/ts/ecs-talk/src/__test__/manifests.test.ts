import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { expect, test } from 'bun:test';

import { composeEDL } from '@odgn/ecs/edl';
import { parseCatalogue } from '@odgn/ecs/store';

import { generateManifests } from '../lean';

const root = join(import.meta.dir, '../../../../../corpus/manifests');
const read = (file: string) => readFileSync(join(root, file), 'utf8');
const { components } = parseCatalogue(read('components.json'));

test('canonical bytes and direct owners in both modes', () => {
  const composition = composeEDL(read('world.edl'), {
    path: join(root, 'world.edl'),
    readFile: file => readFileSync(file, 'utf8')
  });
  const strict = generateManifests(composition, {
    components,
    messages: JSON.parse(read('messages.json')),
    strict: true,
    worldAccess: 'read-only'
  });
  expect(strict).toEqual({
    diagnostics: [],
    manifests: [
      {
        json: read('expected/gate.json'),
        owner: { kind: 'atom', name: 'gate' },
        src: 'shared.talk'
      },
      {
        json: read('expected/chest.json'),
        owner: { kind: 'atom', name: 'chest' },
        src: 'shared.talk'
      },
      {
        json: read('expected/north.json'),
        owner: { kind: 'entity', name: 'north' },
        src: 'edits/north.talk'
      },
      {
        json: read('expected/anonymous.json'),
        owner: { index: 2, kind: 'entity' },
        src: '../inspect.talk'
      }
    ]
  });
  expect(generateManifests(composition, { components })).toEqual({
    diagnostics: [],
    manifests: strict.manifests.map(m => ({
      ...m,
      json: read(`expected/${m.owner.kind}.json`)
    }))
  });
});

test('an entry in memory needs no Script file and no World grant', () => {
  const c = composeEDL(
    'def script { src: string } entity { script {src: "../no.talk"} }'
  );
  const {
    manifests: [m]
  } = generateManifests(c, { worldAccess: 'none' });
  expect(m?.src).toBe('../no.talk');
  expect(
    JSON.parse(m!.json).grants.map((g: { name: string }) => g.name)
  ).toEqual(['clock']);
});

test('collect independent errors without publishing partial output', () => {
  const c = composeEDL(
    'def position { x: string } def script { src: string } atom good {script {src: "a"}} entity bad { absent {} }'
  );
  const { diagnostics, manifests } = generateManifests(c, {
    components,
    messages: [
      { name: 'open' },
      { name: 'open' },
      { name: 'drop', receivers: ['unknown'] },
      { args: ['number'], name: 'give:to:' },
      { args: [{ list: 'bogus' }], name: 'foo' },
      { name: 'on' }
    ]
  });
  expect(manifests).toEqual([]);
  expect(diagnostics.map(d => d.kind)).toEqual([
    ...Array.from({ length: 5 }, () => 'invalid_message' as const),
    'invalid_definition',
    'missing_definition'
  ]);
  expect(diagnostics.at(-1)).toMatchObject({
    location: { line: 1 },
    message: expect.stringContaining('absent'),
    owner: { name: 'bad' }
  });
});

test('empty declarations produce no bindings and paths require a common base', () => {
  const empty = composeEDL(
    'def script {src: string} entity {script {src: ""}}'
  );
  expect(generateManifests(empty)).toEqual({ diagnostics: [], manifests: [] });
  const unanchored = composeEDL(
    'def script {src: string} entity {script {src: "/game/look.talk"}}'
  );
  expect(generateManifests(unanchored).diagnostics).toMatchObject([
    { kind: 'invalid_path', owner: { index: 0, kind: 'entity' } }
  ]);
});

test('reordering message declarations leaves the bytes unchanged', () => {
  const c = composeEDL(read('world.edl'), {
    path: join(root, 'world.edl'),
    readFile: file => readFileSync(file, 'utf8')
  });
  const messages = JSON.parse(read('messages.json'));
  const options = {
    components,
    messages,
    strict: true,
    worldAccess: 'read-only' as const
  };
  const first = generateManifests(c, options);
  expect(first.manifests[0]?.json).toBe(read('expected/gate.json'));
  expect(
    generateManifests(c, { ...options, messages: messages.toReversed() })
  ).toEqual(first);
});
