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

  test('edl fmt formats files in place and --check exits 1 without writing', () => {
    const root = makeTemp();
    const messyPath = join(root, 'messy.edl');
    const messy = 'entity   a  {\n  pos{x:1   y:[1 2, 3,]}\n}\n';
    writeFileSync(messyPath, messy);

    const checkBefore = captureCli(['fmt', '--check', 'messy.edl'], root);
    expect(checkBefore.code).toBe(1);
    expect(checkBefore.stdout).toBe('messy.edl\n');
    expect(checkBefore.stderr).toBe('');
    expect(readFileSync(messyPath, 'utf8')).toBe(messy);

    const fmtRun = captureCli(['fmt', 'messy.edl'], root);
    expect(fmtRun.code).toBe(0);
    expect(fmtRun.stdout).toBe('');
    expect(fmtRun.stderr).toBe('');
    expect(readFileSync(messyPath, 'utf8')).toBe(
      'entity a {\n  pos { x: 1 y: [1, 2, 3] }\n}\n'
    );

    const checkAfter = captureCli(['fmt', '--check', 'messy.edl'], root);
    expect(checkAfter.code).toBe(0);
    expect(checkAfter.stdout).toBe('');
    expect(checkAfter.stderr).toBe('');
  });

  test('edl fmt leaves files with syntax errors untouched while formatting valid siblings and exits 1', () => {
    const root = makeTemp();
    const brokenPath = join(root, 'broken.edl');
    const broken = 'entity a {\n  c { x: }\n}\n';
    const validPath = join(root, 'valid.edl');
    writeFileSync(brokenPath, broken);
    writeFileSync(validPath, 'entity   ok  {  tag  { }  }\n');

    const res = captureCli(['fmt', 'broken.edl', 'valid.edl'], root);
    expect(res.code).toBe(1);
    expect(res.stderr).toContain('broken.edl:2:10 error [syntax]');
    expect(readFileSync(brokenPath, 'utf8')).toBe(broken);
    expect(readFileSync(validPath, 'utf8')).toBe('entity ok { tag {} }\n');

    const checkRes = captureCli(['fmt', '--check', 'broken.edl'], root);
    expect(checkRes.code).toBe(1);
    expect(checkRes.stderr).toContain('broken.edl:2:10 error [syntax]');
    expect(readFileSync(brokenPath, 'utf8')).toBe(broken);
  });

  test('edl fmt uses edl.json entries when no files are given, accepts directories, and exits 2 on bad usage or missing files', () => {
    const root = makeTemp();
    mkdirSync(join(root, 'nested'), { recursive: true });
    writeFileSync(join(root, 'world.edl'), 'entity   a  {}\n');
    writeFileSync(
      join(root, 'edl.json'),
      JSON.stringify({ entries: ['world.edl'] })
    );

    const checkCfg = captureCli(['fmt', '--check'], join(root, 'nested'));
    expect(checkCfg.code).toBe(1);
    expect(readFileSync(join(root, 'world.edl'), 'utf8')).toBe(
      'entity   a  {}\n'
    );

    const fmtCfg = captureCli(['fmt'], join(root, 'nested'));
    expect(fmtCfg.code).toBe(0);
    expect(readFileSync(join(root, 'world.edl'), 'utf8')).toBe('entity a {}\n');

    const repoRoot = resolve(import.meta.dir, '../../../../..');
    const exampleCheck = captureCli(
      ['fmt', '--check', join(repoRoot, 'examples', 'edl')],
      repoRoot
    );
    expect(exampleCheck.code).toBe(0);
    expect(exampleCheck.stdout).toBe('');
    expect(exampleCheck.stderr).toBe('');

    expect(captureCli(['fmt', '--unknown-flag'], root).code).toBe(2);
    expect(captureCli(['fmt', 'missing.edl'], root).code).toBe(2);
    expect(captureCli(['fmt', '--no-config'], root).code).toBe(2);
    expect(captureCli(['fmt', '--help'], root).code).toBe(0);
    expect(captureCli(['lsp', '--help'], root).code).toBe(0);
    expect(captureCli(['lsp', '--unknown-flag'], root).code).toBe(2);

    // An empty directory with no .edl files must exit 2 (even if --config is given)
    const emptyDir = join(root, 'empty-dir');
    mkdirSync(emptyDir, { recursive: true });
    const emptyCheck = captureCli(['fmt', '--check', emptyDir], root);
    expect(emptyCheck.code).toBe(2);
    expect(emptyCheck.stderr).toContain('No EDL files found');
    const emptyWithConfig = captureCli(
      ['fmt', '--check', '-c', join(root, 'edl.json'), emptyDir],
      root
    );
    expect(emptyWithConfig.code).toBe(2);
    expect(emptyWithConfig.stderr).toContain('No EDL files found');
  });
});
