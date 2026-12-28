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

const cases: {
  details?: string[];
  diagnostics: string[];
  edl: string;
  expected?: string;
  messages?: unknown;
  name: string;
  src?: string;
  worldAccess?: 'none';
}[] = JSON.parse(read('cases.json'));
if (!cases.length) {
  throw new Error('No manifest cases');
}
for (const fixture of cases) {
  test(fixture.name, () => {
    const { diagnostics, manifests } = generateManifests(
      composeEDL(fixture.edl),
      {
        components,
        messages: fixture.messages,
        worldAccess: fixture.worldAccess
      }
    );
    expect(diagnostics.map(d => d.kind as string)).toEqual(fixture.diagnostics);
    if (fixture.details) {
      expect(diagnostics.map(d => d.message)).toEqual(fixture.details);
    }
    if (fixture.diagnostics.includes('missing_definition')) {
      expect(diagnostics.at(-1)).toMatchObject({
        location: { line: 1 },
        message: expect.stringContaining('absent'),
        owner: { name: 'bad' }
      });
    }
    if (fixture.diagnostics.includes('invalid_path')) {
      expect(diagnostics[0]?.owner).toEqual({ index: 0, kind: 'entity' });
    }
    expect(manifests).toEqual(
      fixture.expected
        ? [
            {
              json: read(`expected/${fixture.expected}`),
              owner: { index: 0, kind: 'entity' },
              src: fixture.src!
            }
          ]
        : []
    );
  });
}

test('reject ill-formed Unicode before encoding', () => {
  const bad = '\ud800';
  for (const field of [
    { name: bad },
    { description: bad },
    { examples: [bad] },
    { args: [{ literal: bad }] },
    { args: [{ map: [{ key: bad, shape: 'text' }] }] }
  ]) {
    const result = generateManifests(composeEDL('entity {}'), {
      messages: [{ name: 'sample', ...field }]
    });
    expect(result.diagnostics.map(d => d.kind)).toEqual(['invalid_message']);
  }
});

test('decimal fractional place limit', () => {
  for (const places of [6176, 6177]) {
    const literal = { $dec: '0.' + '0'.repeat(places - 1) + '1' };
    const { diagnostics } = generateManifests(composeEDL('entity {}'), {
      messages: [{ args: [{ literal }], name: 'sample' }]
    });
    expect(diagnostics.map(d => d.kind)).toEqual(
      places === 6176 ? [] : ['invalid_message']
    );
  }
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
