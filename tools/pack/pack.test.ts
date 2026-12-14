import { expect, test } from 'bun:test';

import { publishManifest, stripSourcePaths } from './pack';

const versions = new Map([
  ['@odgn/ecs', '0.1.0'],
  ['@odgn/ecs-talk', '0.1.0']
]);

test('points exports at dist, with their declarations', () => {
  const manifest = publishManifest(
    {
      exports: { '.': './src/index.ts', './world': './src/world/index.ts' },
      name: '@odgn/ecs',
      version: '0.1.0'
    },
    versions
  );
  expect(manifest.exports).toEqual({
    '.': { import: './dist/index.js', types: './dist/index.d.ts' },
    './world': {
      import: './dist/world/index.js',
      types: './dist/world/index.d.ts'
    }
  });
  expect(manifest.files).toEqual(['dist']);
  expect('dependencies' in manifest).toBe(false);
});

test('names exact versions for workspace dependencies, and keeps the rest', () => {
  const manifest = publishManifest(
    {
      dependencies: {
        '@northtalk/ts': '0.7.0',
        '@odgn/ecs': 'workspace:*'
      },
      exports: { '.': './src/index.ts' },
      name: '@odgn/ecs-talk',
      version: '0.1.0'
    },
    versions
  );
  expect(manifest.dependencies).toEqual({
    '@northtalk/ts': '0.7.0',
    '@odgn/ecs': '0.1.0'
  });
});

test('fails on a workspace dependency it has no version for', () => {
  expect(() =>
    publishManifest(
      {
        dependencies: { 'odgn-other': 'workspace:*' },
        exports: {},
        name: '@odgn/ecs-talk',
        version: '0.1.0'
      },
      versions
    )
  ).toThrow('@odgn/ecs-talk depends on unknown odgn-other');
});

test('drops the source path comments Bun writes, and nothing else', () => {
  expect(
    stripSourcePaths(
      '// impl/ts/ecs/src/world/index.ts\nconst a = 1;\n// a comment\n'
    )
  ).toBe('const a = 1;\n// a comment\n');
});
