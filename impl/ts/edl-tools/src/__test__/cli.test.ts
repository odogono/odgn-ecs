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

const captureCli = (
  argv: string[],
  cwd: string,
  input?: string | Uint8Array
) => {
  let stdout = '';
  let stderr = '';
  const code = runCli(argv, {
    cwd,
    stderr: s => {
      stderr += s;
    },
    stdin: input === undefined ? undefined : () => input,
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
    writeFileSync(join(root, 'unused.edl'), 'entity unrelated {}');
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
        entries: ['unused.edl'],
        roots: { shared: './nonexistent' }
      })
    );

    const res = captureCli(
      ['check', '--root', `shared=${join(root, 'alt')}`, 'single.edl'],
      root
    );
    expect(res.code).toBe(0);
    expect(res.stderr).toContain('no configured entry reaches single.edl');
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

  test('rejects invalid UTF-8 in a catalogue', () => {
    const root = makeTemp();
    writeFileSync(join(root, 'ok.edl'), 'entity a {}');
    writeFileSync(join(root, 'bad.json'), Buffer.from([0xff]));
    const result = captureCli(
      ['check', '--no-config', '--catalogue', 'bad.json', 'ok.edl'],
      root
    );
    expect(result.code).toBe(2);
    expect(result.stderr).toMatch(/bad.json.*utf-?8/i);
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

  test('edl fmt selects only named files and rejects invalid targets before writing', () => {
    const root = makeTemp();
    const entry = join(root, 'world.edl');
    const generated = join(root, 'generated.edl');
    const messy = 'include  "generated.edl"\n';
    writeFileSync(entry, messy);
    writeFileSync(generated, 'entity   a{}\n');
    writeFileSync(
      join(root, 'edl.json'),
      JSON.stringify({ entries: ['world.edl'] })
    );
    for (const args of [
      [],
      ['--check'],
      ['--config', 'edl.json'],
      ['world.edl', '.'],
      ['world.edl', '-'],
      ['world.edl', 'missing.edl']
    ]) {
      expect(captureCli(['fmt', ...args], root).code).toBe(2);
      expect(readFileSync(entry, 'utf8')).toBe(messy);
    }
    expect(captureCli(['fmt', 'world.edl'], root).code).toBe(0);
    expect(readFileSync(entry, 'utf8')).toBe('include "generated.edl"\n');
    expect(readFileSync(generated, 'utf8')).toBe('entity   a{}\n');
  });

  test('edl fmt streams standalone inputs and keeps stdout clean on errors and checks', () => {
    const root = makeTemp();
    const input = 'include  "missing.edl"\r\noverride   a{}\r\n';
    const formatted = 'include "missing.edl"\r\noverride a {}\r\n';
    expect(captureCli(['fmt'], root, input).code).toBe(2);
    expect(captureCli(['fmt', '--check'], root, '').code).toBe(2);
    expect(captureCli(['fmt', '--check', '-'], root, '').code).toBe(0);
    for (const text of [input, formatted]) {
      expect(captureCli(['fmt', '-'], root, text)).toEqual({
        code: 0,
        stderr: '',
        stdout: formatted
      });
      expect(captureCli(['fmt', '--check', '-'], root, text)).toEqual({
        code: text === input ? 1 : 0,
        stderr: '',
        stdout: ''
      });
    }
    const bad = captureCli(['fmt', '-'], root, 'entity a {');
    expect(bad.code).toBe(1);
    expect(bad.stdout).toBe('');
    expect(bad.stderr).toContain('<stdin>:1:');
  });

  test('edl fmt refuses invalid UTF-8 before replacing bytes inside literals', () => {
    const root = makeTemp();
    const bytes = Buffer.concat([
      Buffer.from('entity   a { c { x: "'),
      Buffer.from([255]),
      Buffer.from('" } }')
    ]);
    const path = join(root, 'bad.edl');
    writeFileSync(path, bytes);
    for (const arg of ['bad.edl', '-']) {
      const result = captureCli(['fmt', arg], root, bytes);
      expect(result.code).toBe(2);
      expect(result.stdout).toBe('');
      expect(result.stderr).toContain('invalid UTF-8');
    }
    expect(readFileSync(path)).toEqual(bytes);
  });

  test('fmt and lsp report usage errors and support help', () => {
    const root = makeTemp();
    expect(captureCli(['fmt', '--unknown-flag'], root).code).toBe(2);
    expect(captureCli(['fmt', 'missing.edl'], root).code).toBe(2);
    expect(captureCli(['fmt', '--no-config'], root).code).toBe(2);
    expect(captureCli(['fmt', '--help'], root).code).toBe(0);
    expect(captureCli(['lsp', '--help'], root).code).toBe(0);
    expect(captureCli(['lsp', '--unknown-flag'], root).code).toBe(2);
  });
});

describe('project-aware checks', () => {
  test('checks every consumer of an external Override and labels only affected entries', () => {
    const root = makeTemp();
    const project = join(root, 'game');
    mkdirSync(project);
    writeFileSync(
      join(project, 'edl.json'),
      JSON.stringify({
        entries: ['a.edl', 'b.edl', 'unrelated.edl'],
        roots: { shared: '..' }
      })
    );
    writeFileSync(
      join(root, 'override.edl'),
      'override gate { position { x: 2 } }'
    );
    writeFileSync(
      join(project, 'a.edl'),
      'include "shared:override.edl"\nentity gate {}'
    );
    writeFileSync(
      join(project, 'b.edl'),
      'include "../override.edl"\nentity gate {}'
    );
    writeFileSync(join(project, 'unrelated.edl'), 'bad input');
    const args = [
      'check',
      '--project',
      'game/edl.json',
      '--json',
      'override.edl',
      'game/a.edl'
    ];
    const both = captureCli(args, root);
    expect(both.code).toBe(0);
    const result = JSON.parse(both.stdout);
    expect(result.entries).toEqual(
      ['a.edl', 'b.edl'].map(f => join(project, f))
    );
    expect(result.diagnostics).toHaveLength(1);
    expect(result.diagnostics[0].kind).toBe('unchecked_component');
    expect(result.diagnostics[0].entry).toBeUndefined();
    writeFileSync(join(project, 'b.edl'), 'include "../override.edl"');
    const one = captureCli(args, root);
    expect(one.code).toBe(1);
    expect(JSON.parse(one.stdout).diagnostics).toContainEqual(
      expect.objectContaining({
        entry: join(project, 'b.edl'),
        kind: 'missing_target'
      })
    );
    expect(
      captureCli(['check', '--project=game/edl.json', 'override.edl'], root)
        .stdout
    ).toContain('(via game/b.edl)');
    expect(
      captureCli(['check', '--no-config', '--project', 'game/edl.json'], root)
        .code
    ).toBe(2);
  });

  test('reports blocked traversal instead of guessing a shared file is standalone', () => {
    const root = makeTemp();
    writeFileSync(
      join(root, 'edl.json'),
      JSON.stringify({ entries: ['world.edl'] })
    );
    writeFileSync(
      join(root, 'shared.edl'),
      'override gate { position { x: 2 } }'
    );
    const args = ['check', '--json', 'shared.edl'];
    const missing = captureCli(args, root);
    expect(missing.code).toBe(2);
    expect(missing.stderr).toContain('world.edl');
    expect(missing.stderr).not.toContain('no configured entry reaches');
    writeFileSync(
      join(root, 'world.edl'),
      'include "shared.edl"\nentity gate { x }'
    );
    const broken = captureCli(args, root);
    expect(broken.code).toBe(1);
    expect(broken.stderr).toContain('shared.edl');
    expect(broken.stderr).toContain('world.edl');
    expect(JSON.parse(broken.stdout).diagnostics).toMatchObject([
      { kind: 'syntax', source: join(root, 'world.edl') }
    ]);
    writeFileSync(join(root, 'world.edl'), 'include "parent.edl"');
    writeFileSync(join(root, 'shared.edl'), 'entity ok {}');
    expect(captureCli(args, root).code).toBe(1);
    writeFileSync(join(root, 'parent.edl'), 'include "shared.edl"');
    const fixed = captureCli(args, root);
    expect(fixed.code).toBe(0);
    expect(fixed.stderr).toBe('');
    expect(JSON.parse(fixed.stdout).entries).toEqual([join(root, 'world.edl')]);
  });

  test('groups an error shared by a subset in text and keeps per-entry JSON', () => {
    const root = makeTemp();
    writeFileSync(
      join(root, 'edl.json'),
      JSON.stringify({ entries: ['a.edl', 'b.edl', 'c.edl'] })
    );
    writeFileSync(join(root, 's.edl'), 'override gate {}');
    for (const file of ['a.edl', 'b.edl', 'c.edl']) {
      writeFileSync(
        join(root, file),
        'include "s.edl"' + (file === 'c.edl' ? '\nentity gate {}' : '')
      );
    }
    const text = captureCli(['check', 's.edl'], root);
    expect(text.code).toBe(1);
    expect(text.stdout.match(/missing_target/g)).toHaveLength(1);
    expect(text.stdout).toContain('(via a.edl, b.edl)');
    const json = captureCli(['check', '--json', 's.edl'], root);
    expect(JSON.parse(json.stdout).diagnostics).toMatchObject([
      { entry: join(root, 'a.edl') },
      { entry: join(root, 'b.edl') }
    ]);
  });

  test('suggests inputs only when allowed by configuration flags', () => {
    const root = makeTemp();
    expect(captureCli(['check'], root).stderr).toContain('--project');
    const explicit = captureCli(['check', '--no-config'], root);
    expect(explicit.code).toBe(2);
    expect(explicit.stderr).toContain('Pass an EDL file');
    expect(explicit.stderr).not.toContain('found above');
  });

  test('catalogue and warning policies work independently and preserve severity', () => {
    const root = makeTemp();
    writeFileSync(join(root, 'world.edl'), 'entity gate { link { to: 1 } }');
    writeFileSync(join(root, 'components.json'), CATALOGUE_JSON);
    const args = [
      'check',
      '--no-config',
      'world.edl',
      '--json',
      '--require-catalogue'
    ];
    expect(captureCli(args, root).code).toBe(2);
    args.push('--catalogue', 'components.json');
    expect(captureCli(args, root).code).toBe(0);
    const strict = captureCli([...args, '--warnings-as-errors'], root);
    expect(strict.code).toBe(1);
    expect(JSON.parse(strict.stdout)).toMatchObject({
      diagnostics: [{ kind: 'raw_eid_reference', severity: 'warning' }],
      ok: false
    });
    writeFileSync(join(root, 'world.edl'), 'entity gate {}');
    expect(captureCli([...args, '--warnings-as-errors'], root).code).toBe(0);
  });
});

test('rejects misspelled catalogue options without restricting JSON defaults', () => {
  const root = makeTemp();
  writeFileSync(join(root, 'world.edl'), 'entity a {}');
  const column = {
    default: { case_insensitve: true },
    name: 'data',
    type: 'json'
  };
  const run = (extra: object) => {
    writeFileSync(
      join(root, 'components.json'),
      JSON.stringify({
        components: [{ columns: [{ ...column, ...extra }], name: 'bag' }],
        version: 1
      })
    );
    return captureCli(
      ['check', '--no-config', '--catalogue', 'components.json', 'world.edl'],
      root
    );
  };
  expect(run({}).code).toBe(0);
  const invalid = run({ case_insensitve: true });
  expect(invalid.code).toBe(2);
  expect(invalid.stderr).toContain('components[0].columns[0].case_insensitve');
});
