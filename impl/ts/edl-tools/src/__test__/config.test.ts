import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { afterEach, describe, expect, test } from 'bun:test';

import { ConfigError, findConfig, loadConfig, parseConfig } from '../config';

const temps: string[] = [];
const makeTemp = () => {
  const dir = mkdtempSync(join(tmpdir(), 'edl-tools-config-'));
  temps.push(dir);
  return dir;
};

afterEach(() => {
  while (temps.length > 0) {
    rmSync(temps.pop()!, { force: true, recursive: true });
  }
});

describe('edl.json configuration', () => {
  test('walks up from nested files and directories to find edl.json', () => {
    const root = makeTemp();
    const nested = join(root, 'a', 'b', 'c');
    mkdirSync(nested, { recursive: true });
    const configPath = join(root, 'edl.json');
    const filePath = join(nested, 'world.edl');
    writeFileSync(configPath, '{"entries": ["world.edl"]}\n');
    writeFileSync(filePath, 'entity a {}\n');

    expect(findConfig(filePath)).toBe(configPath);
    expect(findConfig(nested)).toBe(configPath);
    expect(findConfig(root)).toBe(configPath);
  });

  test('resolves entries, roots and catalogue relative to edl.json', () => {
    const root = makeTemp();
    const configDir = join(root, 'game');
    mkdirSync(configDir, { recursive: true });
    const configPath = join(configDir, 'edl.json');
    writeFileSync(
      configPath,
      JSON.stringify({
        catalogue: 'schemas/components.json',
        entries: ['world.edl', 'zones/town.edl'],
        roots: { shared: '../shared/edl' }
      })
    );

    const loaded = loadConfig(configPath);
    expect(loaded).toEqual({
      catalogue: resolve(configDir, 'schemas/components.json'),
      dir: configDir,
      entries: [
        resolve(configDir, 'world.edl'),
        resolve(configDir, 'zones/town.edl')
      ],
      path: configPath,
      roots: { shared: resolve(root, 'shared/edl') }
    });
  });

  test('rejects invalid JSON, unknown keys and bad field types', () => {
    expect(() => parseConfig('{bad', '/x/edl.json')).toThrow(ConfigError);
    expect(() => parseConfig('[]', '/x/edl.json')).toThrow(ConfigError);
    expect(() => parseConfig('{"extra": true}', '/x/edl.json')).toThrow(
      ConfigError
    );
    expect(() =>
      parseConfig('{"entries": "world.edl"}', '/x/edl.json')
    ).toThrow(ConfigError);
    expect(() => parseConfig('{"entries": [""]}', '/x/edl.json')).toThrow(
      ConfigError
    );
    expect(() =>
      parseConfig('{"roots": {"a": "./dir"}}', '/x/edl.json')
    ).toThrow(ConfigError);
    expect(() =>
      parseConfig('{"roots": {"ab:c": "./dir"}}', '/x/edl.json')
    ).toThrow(ConfigError);
    expect(() => parseConfig('{"catalogue": 123}', '/x/edl.json')).toThrow(
      ConfigError
    );
  });
});
