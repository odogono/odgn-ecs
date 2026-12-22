import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { afterEach, describe, expect, test } from 'bun:test';

import { defineComponent, s } from '@odgn/ecs/component';
import { exportCatalogue, parseCatalogue } from '@odgn/ecs/store';

import { runCli } from '../cli-main';

const temps: string[] = [];
const makeTemp = () => {
  const dir = mkdtempSync(join(tmpdir(), 'edl-tools-cli-'));
  temps.push(dir);
  return dir;
};

afterEach(() => {
  while (temps.length > 0) {
    rmSync(temps.pop()!, { force: true, recursive: true });
  }
});

const captureCli = (argv: string[], cwd: string) => {
  let stdout = '';
  let stderr = '';
  const code = runCli(argv, {
    cwd,
    stderr: s => {
      stderr += s;
    },
    stdout: s => {
      stdout += s;
    }
  });
  return { code, stderr, stdout };
};

const CATALOGUE_JSON = exportCatalogue([
  defineComponent({
    id: 'position',
    schema: { x: s.int(), y: s.int().default(0) }
  }),
  defineComponent({
    id: 'link',
    schema: { to: s.entityId().optional() }
  })
]);

describe('edl CLI', () => {
  test('checks entries from nearest edl.json and supports --json', () => {
    const root = makeTemp();
    mkdirSync(join(root, 'shared'), { recursive: true });
    mkdirSync(join(root, 'nested'), { recursive: true });
    writeFileSync(join(root, 'components.json'), CATALOGUE_JSON);
    writeFileSync(
      join(root, 'shared', 'atoms.edl'),
      'atom base { position { x: 1 } }\n'
    );
    writeFileSync(
      join(root, 'world.edl'),
      'include "shared:atoms.edl"\nentity gate : base {}\n'
    );
    writeFileSync(
      join(root, 'edl.json'),
      JSON.stringify({
        catalogue: 'components.json',
        entries: ['world.edl'],
        roots: { shared: './shared' }
      })
    );

    const res = captureCli(['check', '--json'], join(root, 'nested'));
    expect(res.code).toBe(0);
    expect(res.stderr).toBe('');
    const json = JSON.parse(res.stdout) as {
      diagnostics: unknown[];
      entries: string[];
      ok: boolean;
      version: number;
    };
    expect(json).toEqual({
      diagnostics: [],
      entries: [resolve(root, 'world.edl')],
      ok: true,
      version: 1
    });
  });

  test('CLI flags override edl.json fields and warnings keep exit status 0', () => {
    const root = makeTemp();
    mkdirSync(join(root, 'alt'), { recursive: true });
    writeFileSync(join(root, 'components.json'), CATALOGUE_JSON);
    writeFileSync(
      join(root, 'alt', 'atoms.edl'),
      'atom base { position { x: 5 } }\n'
    );
    writeFileSync(
      join(root, 'single.edl'),
      'include "shared:atoms.edl"\nentity a : base {}\nentity b { link { to: 1 } }\n'
    );
    writeFileSync(
      join(root, 'edl.json'),
      JSON.stringify({
        catalogue: 'components.json',
        entries: ['missing-unused-entry.edl'],
        roots: { shared: './nonexistent' }
      })
    );

    const res = captureCli(
      ['check', '--root', `shared=${join(root, 'alt')}`, 'single.edl'],
      root
    );
    expect(res.code).toBe(0);
    expect(res.stderr).toBe('');
    expect(res.stdout).toContain('single.edl:3:19 warning [raw_eid_reference]');
  });

  test('returns exit code 1 on validation errors and formats human and JSON output', () => {
    const root = makeTemp();
    writeFileSync(join(root, 'components.json'), CATALOGUE_JSON);
    writeFileSync(
      join(root, 'bad.edl'),
      'entity a { position { x: "oops" } }\n'
    );

    const textRes = captureCli(
      ['check', '--no-config', '--catalogue', 'components.json', 'bad.edl'],
      root
    );
    expect(textRes.code).toBe(1);
    expect(textRes.stdout).toContain('bad.edl:1:23 error [invalid_value]');

    const jsonRes = captureCli(
      [
        'check',
        '--no-config',
        '--json',
        '--catalogue',
        'components.json',
        'bad.edl'
      ],
      root
    );
    expect(jsonRes.code).toBe(1);
    const parsed = JSON.parse(jsonRes.stdout) as {
      diagnostics: { kind: string; severity: string }[];
      ok: boolean;
      version: number;
    };
    expect(parsed.version).toBe(1);
    expect(parsed.ok).toBe(false);
    expect(parsed.diagnostics[0]).toMatchObject({
      kind: 'invalid_value',
      severity: 'error'
    });
  });

  test('returns exit code 2 for bad usage, unreadable entry, or invalid config/catalogue', () => {
    const root = makeTemp();

    expect(captureCli([], root).code).toBe(2);
    expect(captureCli(['unknown'], root).code).toBe(2);
    expect(captureCli(['check', '--bogus'], root).code).toBe(2);
    expect(captureCli(['check'], root).code).toBe(2);
    expect(captureCli(['check', 'does-not-exist.edl'], root).code).toBe(2);

    writeFileSync(join(root, 'ok.edl'), 'entity a {}\n');
    writeFileSync(
      join(root, 'bad-cat.json'),
      '{"version": 99, "components": []}'
    );
    expect(
      captureCli(
        ['check', '--no-config', '--catalogue', 'bad-cat.json', 'ok.edl'],
        root
      ).code
    ).toBe(2);

    writeFileSync(join(root, 'edl.json'), '{not-json');
    expect(captureCli(['check'], root).code).toBe(2);
  });

  test('accepts a directory containing edl.json', () => {
    const root = makeTemp();
    const project = join(root, 'proj');
    mkdirSync(project, { recursive: true });
    writeFileSync(join(project, 'components.json'), CATALOGUE_JSON);
    writeFileSync(
      join(project, 'world.edl'),
      'entity a { position { x: 1 } }\n'
    );
    writeFileSync(
      join(project, 'edl.json'),
      JSON.stringify({ catalogue: 'components.json', entries: ['world.edl'] })
    );

    const res = captureCli(['check', project], root);
    expect(res.code).toBe(0);
    expect(res.stdout).toBe('');
  });

  test('runs cleanly against examples/edl and its catalogue is canonical', () => {
    const repoRoot = resolve(import.meta.dir, '../../../../..');
    const exampleDir = join(repoRoot, 'examples', 'edl');
    const catalogueText = readFileSync(
      join(exampleDir, 'components.json'),
      'utf8'
    );
    expect(exportCatalogue(parseCatalogue(catalogueText).components)).toBe(
      catalogueText
    );

    const res = captureCli(['check', '--json', exampleDir], repoRoot);
    expect(res.code).toBe(0);
    expect(res.stderr).toBe('');
    const parsed = JSON.parse(res.stdout) as {
      diagnostics: unknown[];
      ok: boolean;
      version: number;
    };
    expect(parsed.version).toBe(1);
    expect(parsed.ok).toBe(true);
    expect(parsed.diagnostics).toEqual([]);
  });
});
