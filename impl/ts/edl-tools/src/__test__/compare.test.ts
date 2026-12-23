import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, test } from 'bun:test';

import { runCli } from '../cli-main';
import {
  COMPARE_OUTPUT_VERSION,
  PREFLIGHT_NOTE,
  compareEntries,
  formatComparisonJson,
  formatComparisonText,
  type CompareResult
} from '../compare';

const temps: string[] = [];
const makeTemp = () => {
  const dir = mkdtempSync(join(tmpdir(), 'edl-tools-compare-'));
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

describe('edl compare engine', () => {
  test('moving declarations between lines leaves values and origins unchanged', () => {
    const left = `
atom gate {
  position { x: 0 y: 1 }
}
entity north : gate {}
entity { tag {} }
def position {
  x: int
  y: int null
}
`;
    const right = `
# shifted down by comments and blank lines


def position {
  x: int
  y: int
}

entity { tag {} }

atom gate {
  position {
    y: 1
    x: 0
  }
}

entity north : gate {}
`;
    const result = compareEntries({ text: left }, { text: right });
    expect(result.hasDifferences).toBe(false);
    expect(result.version).toBe(COMPARE_OUTPUT_VERSION);
    expect(result.note).toBe(PREFLIGHT_NOTE);
    const text = formatComparisonText(result);
    expect(text).toContain('No differences.');
    expect(text).toContain('Preflight');
  });

  test('matches named Entities, following was only when old name is gone from right', () => {
    const left = `
entity shed_door { position { x: 1 } }
entity old_keep { position { x: 2 } }
entity gone { tag {} }
`;
    const right = `
entity garden_door was shed_door { position { x: 5 } }
entity old_keep { position { x: 2 } }
entity new_keep was old_keep { position { x: 9 } }
entity fresh { tag {} }
`;
    const result = compareEntries({ text: left }, { text: right });
    expect(result.hasDifferences).toBe(true);
    expect(result.entities.renamed).toHaveLength(1);
    expect(result.entities.renamed[0]).toMatchObject({
      from: 'shed_door',
      to: 'garden_door'
    });
    expect(result.entities.removed.map(e => e.name)).toEqual(['gone']);
    // `old_keep` stayed on the right, so `new_keep` is added rather than renamed.
    expect(result.entities.added.map(e => e.name)).toEqual([
      'fresh',
      'new_keep'
    ]);
    expect(result.entities.changed).toHaveLength(1);
    expect(result.entities.changed[0]).toMatchObject({
      from: 'shed_door',
      name: 'garden_door'
    });
    expect(result.entities.changed[0]?.changes[0]).toMatchObject({
      after: { present: true, value: 5 },
      before: { present: true, value: 1 },
      component: 'position',
      property: 'x'
    });
  });

  test('groups effective changes by winning declaration, follows References, and lists unchanged Overrides', () => {
    const leftFiles: Record<string, string> = {
      '/left/main.edl': [
        'include "world.edl"',
        'override gate_42 { position { x: 99 } }'
      ].join('\n'),
      '/left/world.edl': [
        'atom gate {',
        '  position { x: 0 }',
        '}',
        ...Array.from(
          { length: 12 },
          (_, i) => `entity gate_${String(i + 1).padStart(2, '0')} : gate {}`
        ),
        'entity gate_42 : gate {}',
        'entity marker { position { x: $gate_01.position.x } }'
      ].join('\n')
    };
    const rightFiles: Record<string, string> = {
      '/right/main.edl': [
        'include "world.edl"',
        'override gate_42 { position { x: 99 } }'
      ].join('\n'),
      '/right/world.edl': [
        'atom gate {',
        '  position { x: 5 }',
        '}',
        ...Array.from(
          { length: 12 },
          (_, i) => `entity gate_${String(i + 1).padStart(2, '0')} : gate {}`
        ),
        'entity gate_42 : gate {}',
        'entity marker { position { x: $gate_01.position.x } }'
      ].join('\n')
    };

    const result = compareEntries(
      { path: '/left/main.edl', readFile: f => leftFiles[f]! },
      { path: '/right/main.edl', readFile: f => rightFiles[f]! }
    );

    expect(result.hasDifferences).toBe(true);
    // All 12 gates + marker (via Reference to $gate_01.position.x) group under `atom gate`.
    expect(result.entities.groups).toHaveLength(1);
    const [group] = result.entities.groups;
    expect(group?.component).toBe('position');
    expect(group?.property).toBe('x');
    expect(group?.before).toEqual({ present: true, value: 0 });
    expect(group?.after).toEqual({ present: true, value: 5 });
    expect(group?.rightOrigin).toMatchObject({
      kind: 'atom',
      location: { column: 14, line: 2, source: '/right/world.edl' },
      name: 'gate'
    });
    expect(group?.entities).toHaveLength(13);
    expect(group?.entities).toContain('marker');
    expect(group?.unchanged).toEqual([
      {
        entity: 'gate_42',
        winner: {
          kind: 'override',
          location: { column: 31, line: 2, source: '/right/main.edl' },
          name: 'gate_42'
        }
      }
    ]);

    // Human output abbreviates entity list and prints unchanged Override + Preflight note.
    const text = formatComparisonText(result, '/right');
    expect(text).toContain('position.x  0 → 5    atom gate, world.edl:2:14');
    expect(text).toContain('13 Entities: gate_01, gate_02,');
    expect(text).toContain('…');
    expect(text).toContain('unchanged: gate_42, Override at main.edl:2:31');
    expect(text).toContain('Preflight');

    // JSON lists every Entity in full, including `via` on the Reference-sourced Entity.
    const json = JSON.parse(formatComparisonJson(result)) as CompareResult;
    expect(json.entities.changed).toHaveLength(13);
    const marker = json.entities.changed.find(e => e.name === 'marker');
    expect(marker?.changes[0]?.rightOrigin).toMatchObject({
      kind: 'atom',
      name: 'gate',
      via: ['$gate_01.position.x']
    });
  });

  test('shows earlier contributions when an Override is added or removed', () => {
    const base = `atom gate { position { x: 0 } }
entity g : gate {}
`;
    const withOverride = `atom gate { position { x: 0 } }
entity g : gate {}
override g { position { x: 7 } }
`;
    const added = compareEntries(
      { path: '/a/world.edl', text: base },
      { path: '/b/world.edl', text: withOverride }
    );
    expect(added.entities.groups).toHaveLength(1);
    expect(added.entities.groups[0]?.rightEarlier).toEqual([
      {
        kind: 'atom',
        location: { column: 24, line: 1, source: '/b/world.edl' },
        name: 'gate'
      }
    ]);
    expect(added.entities.groups[0]?.leftEarlier).toEqual([]);
    const addedText = formatComparisonText(added, '/b');
    expect(addedText).toContain('earlier: atom gate, world.edl:1:24');

    const removed = compareEntries(
      { path: '/a/world.edl', text: withOverride },
      { path: '/b/world.edl', text: base }
    );
    expect(removed.entities.groups).toHaveLength(1);
    expect(removed.entities.groups[0]?.rightEarlier).toEqual([]);
    expect(removed.entities.groups[0]?.leftEarlier).toEqual([
      {
        kind: 'atom',
        location: { column: 24, line: 1, source: '/a/world.edl' },
        name: 'gate'
      }
    ]);
    const removedText = formatComparisonText(removed, '/b');
    expect(removedText).toContain(
      'earlier (was): atom gate, /a/world.edl:1:24'
    );
  });

  test('does not apply defaults: omitted property differs from explicit value or null', () => {
    const left = `
def position {
  x: int default 0
  y: int
}
entity a { position {} }
entity b { position { y: null } }
entity c {}
`;
    const right = `
def position {
  x: int default 0
  y: int
}
entity a { position { x: 0 } }
entity b { position {} }
entity c { tag {} }
`;
    const result = compareEntries({ text: left }, { text: right });
    expect(result.hasDifferences).toBe(true);
    const byName = new Map(result.entities.changed.map(e => [e.name, e]));
    expect(byName.get('a')?.changes[0]).toMatchObject({
      after: { present: true, value: 0 },
      before: { present: false },
      component: 'position',
      property: 'x'
    });
    expect(byName.get('b')?.changes[0]).toMatchObject({
      after: { present: false },
      before: { present: true, value: null },
      component: 'position',
      property: 'y'
    });
    expect(byName.get('c')?.changes[0]).toMatchObject({
      after: { present: true, value: {} },
      before: { present: false },
      component: 'tag',
      componentAction: 'added'
    });
  });

  test('lists Lineage changes separately and reports no Entity value changes when moving a value into an Atom', () => {
    const left = `
entity gate_1 { position { x: 5 } }
`;
    const right = `
atom gate { position { x: 5 } }
entity gate_1 : gate {}
`;
    const result = compareEntries({ text: left }, { text: right });
    expect(result.hasDifferences).toBe(true);
    expect(result.entities.changed).toEqual([]);
    expect(result.entities.groups).toEqual([]);
    expect(result.entities.lineageChanges).toHaveLength(1);
    expect(result.entities.lineageChanges[0]).toMatchObject({
      from: [],
      name: 'gate_1',
      to: ['gate']
    });
    expect(result.atoms.added.map(a => a.name)).toEqual(['gate']);
  });

  test('compares Atoms and Component Definitions in their own sections', () => {
    const left = `
def pos { x: int }
def old_def { n: string }
atom a { pos { x: 1 } }
atom b : a {}
`;
    const right = `
def pos {
  x: int not null
  y: int default 0
}
def new_def { flag: boolean }
atom a { pos { x: 2 } }
atom b {}
atom c { pos { x: 3 } }
`;
    const result = compareEntries({ text: left }, { text: right });
    expect(result.definitions.added.map(d => d.name)).toEqual(['new_def']);
    expect(result.definitions.removed.map(d => d.name)).toEqual(['old_def']);
    expect(result.definitions.changed).toHaveLength(1);
    expect(
      result.definitions.changed[0]?.columns.map(c => [c.name, c.kind])
    ).toEqual([
      ['x', 'changed'],
      ['y', 'added']
    ]);
    expect(result.atoms.added.map(a => a.name)).toEqual(['c']);
    expect(result.atoms.changed.map(a => a.name)).toEqual(['a', 'b']);
    expect(result.atoms.lineageChanges).toHaveLength(1);
    expect(result.atoms.lineageChanges[0]).toMatchObject({
      from: ['a'],
      name: 'b',
      to: []
    });
  });

  test('compares anonymous Entities as a multiset ignoring order', () => {
    const left = `
entity { pos { x: 1 } }
entity { pos { x: 2 } }
entity { pos { x: 2 } }
`;
    const right = `
entity { pos { x: 2 } }
entity { pos { x: 3 } }
entity { pos { x: 1 } }
`;
    const result = compareEntries({ text: left }, { text: right });
    expect(result.anonymous.removed).toHaveLength(1);
    expect(result.anonymous.removed[0]?.components).toEqual({ pos: { x: 2 } });
    expect(result.anonymous.added).toHaveLength(1);
    expect(result.anonymous.added[0]?.components).toEqual({ pos: { x: 3 } });
  });

  test('distinguishes bare Reference from quoted text with same spelling', () => {
    const left = 'entity a {}\nentity b { link { to: $a } }\n';
    const right = 'entity a {}\nentity b { link { to: "$a" } }\n';
    const result = compareEntries({ text: left }, { text: right });
    expect(result.hasDifferences).toBe(true);
    expect(result.entities.groups[0]?.before).toEqual({
      present: true,
      reference: true,
      value: '$a'
    });
    expect(result.entities.groups[0]?.after).toEqual({
      present: true,
      value: '$a'
    });
    const text = formatComparisonText(result);
    expect(text).toContain('link.to  $a → "$a"');
  });
});

describe('edl compare CLI', () => {
  test('uses each entry point path’s own edl.json and respects --check and --json exit codes', () => {
    const root = makeTemp();
    const leftDir = join(root, 'v1');
    const rightDir = join(root, 'v2');
    mkdirSync(join(leftDir, 'shared'), { recursive: true });
    mkdirSync(join(rightDir, 'shared'), { recursive: true });

    writeFileSync(
      join(leftDir, 'edl.json'),
      JSON.stringify({ entries: ['world.edl'], roots: { shared: './shared' } })
    );
    writeFileSync(
      join(rightDir, 'edl.json'),
      JSON.stringify({ entries: ['world.edl'], roots: { shared: './shared' } })
    );
    writeFileSync(
      join(leftDir, 'shared', 'atoms.edl'),
      'atom gate { position { x: 0 } }\n'
    );
    writeFileSync(
      join(rightDir, 'shared', 'atoms.edl'),
      'atom gate { position { x: 5 } }\n'
    );
    writeFileSync(
      join(leftDir, 'world.edl'),
      'include "shared:atoms.edl"\nentity north : gate {}\n'
    );
    writeFileSync(
      join(rightDir, 'world.edl'),
      'include "shared:atoms.edl"\nentity north : gate {}\n'
    );

    // Plain compare exits 0 even with differences.
    const plain = captureCli(
      ['compare', join(leftDir, 'world.edl'), join(rightDir, 'world.edl')],
      root
    );
    expect(plain.code).toBe(0);
    expect(plain.stderr).toBe('');
    expect(plain.stdout).toContain('position.x  0 → 5');
    expect(plain.stdout).toContain('Preflight');

    // --check exits 1 when differences exist, 0 when identical.
    const checkedDiff = captureCli(
      [
        'compare',
        '--check',
        '--json',
        join(leftDir, 'world.edl'),
        join(rightDir, 'world.edl')
      ],
      root
    );
    expect(checkedDiff.code).toBe(1);
    const parsed = JSON.parse(checkedDiff.stdout) as CompareResult;
    expect(parsed.version).toBe(1);
    expect(parsed.hasDifferences).toBe(true);
    expect(parsed.entities.changed.map(e => e.name)).toEqual(['north']);

    const checkedSame = captureCli(
      ['compare', '--check', leftDir, leftDir],
      root
    );
    expect(checkedSame.code).toBe(0);
  });

  test('returns exit code 2 for bad usage, unreadable file, or invalid EDL input', () => {
    const root = makeTemp();
    writeFileSync(join(root, 'ok.edl'), 'entity a {}\n');
    writeFileSync(join(root, 'broken.edl'), 'entity a { x }\n');

    expect(captureCli(['compare'], root).code).toBe(2);
    expect(captureCli(['compare', 'ok.edl'], root).code).toBe(2);
    expect(captureCli(['compare', 'ok.edl', 'missing.edl'], root).code).toBe(2);
    expect(captureCli(['compare', 'ok.edl', 'broken.edl'], root).code).toBe(2);
    expect(
      captureCli(['compare', '--bogus', 'ok.edl', 'ok.edl'], root).code
    ).toBe(2);
  });
});

const renameExample = (name: string, was: string) => ({
  text: `
entity ${name} ${was} {}
atom spare { bag { data: [ $${name}, { target: $${name} } ] } }
entity keeper : spare { link { to: $${name} } }
entity { link { to: $${name} } }
`
});

const collectionExample = (x: number, y: number) => ({
  text: `
entity a { pos { x: ${x} } }
entity b { pos { y: ${y} } }
entity source { bag { data: { p: $b.pos.y } } }
entity marker { bag { data: [$a.pos.x, { other: $source.bag.data.p }] } }
`
});

const scriptExample = (dir: string, source: string, src: string) => ({
  path: dir + '/' + source,
  projectDir: dir,
  text: `entity a { script { src: "${src}" } }`
});

const includedScriptExample = (dir: string) => ({
  path: dir + '/world.edl',
  readFile: () => 'entity a { script { src: "run.talk" } }',
  text: 'include "sub/source.edl"'
});

describe('comparison identity and attribution', () => {
  test('a rename preserves symbolic targets in named, anonymous and unused Atom data', () => {
    const result = compareEntries(
      renameExample('gate', ''),
      renameExample('north', 'was gate')
    );
    expect(result.entities.renamed).toHaveLength(1);
    expect(result.entities.changed).toEqual([]);
    expect(result.atoms.changed).toEqual([]);
    expect(result.anonymous).toEqual({ added: [], removed: [] });
    expect(result.provenance).toEqual([]);
  });

  test('ambiguous claims fail with both source locations and exit 2', () => {
    const dir = makeTemp();
    writeFileSync(join(dir, 'old.edl'), 'entity gate {}');
    writeFileSync(
      join(dir, 'new.edl'),
      'entity a was gate {}\nentity b was gate {}'
    );
    const result = captureCli(['compare', 'old.edl', 'new.edl'], dir);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("'a' at new.edl:1:");
    expect(result.stderr).toContain("'b' at new.edl:2:");
  });

  test('nested References retain type information in snapshots and changed properties', () => {
    const result = compareEntries(
      { text: 'entity a {}\nentity b { bag { data: [$a, "$a"] } }' },
      {
        text: 'entity a {}\nentity b { bag { data: ["$a", "$a"] } }\nentity c { bag { data: { target: $a } } }'
      }
    );
    const json = JSON.parse(formatComparisonJson(result)) as CompareResult;
    expect(json.entities.added[0]?.referencePaths).toEqual([
      ['bag', 'data', 'target']
    ]);
    expect(json.entities.changed[0]?.changes[0]?.before).toMatchObject({
      referencePaths: [['0']]
    });
    expect(json.entities.groups[0]?.before).toEqual({
      present: true,
      reference: true,
      value: '$a'
    });
    expect(json.entities.groups[0]?.after).toEqual({
      present: true,
      value: '$a'
    });
  });

  test('one property retains multiple leaf suppliers, including a path through a map', () => {
    const result = compareEntries(
      collectionExample(1, 2),
      collectionExample(3, 4)
    );
    const marker = result.entities.changed.find(e => e.name === 'marker')!;
    expect(marker.changes).toHaveLength(1);
    expect(marker.changes[0]?.elements).toMatchObject([
      { path: ['0'], rightOrigin: { name: 'a', via: ['$a.pos.x'] } },
      {
        path: ['1', 'other'],
        rightOrigin: { name: 'b', via: ['$source.bag.data.p', '$b.pos.y'] }
      }
    ]);
    const text = formatComparisonText(result);
    expect(text).toContain('bag.data[0]  1 → 3');
    expect(text).toContain('bag.data[1]["other"]  2 → 4');
  });

  test('compares Script locations relative to the project, including the entry file', () => {
    const a = scriptExample('/left', 'sub/world.edl', 'run.talk');
    expect(
      compareEntries(a, scriptExample('/right', 'world.edl', 'sub/run.talk'))
        .hasDifferences
    ).toBe(false);
    expect(
      compareEntries(a, scriptExample('/right', 'world.edl', 'run.talk'))
        .hasDifferences
    ).toBe(true);

    expect(
      compareEntries(includedScriptExample('/a'), includedScriptExample('/b'), {
        includeProvenance: true
      }).hasDifferences
    ).toBe(false);
  });

  test('reports changed assignment origin, ignores line movement and keeps default check clean', () => {
    const root = makeTemp();
    for (const side of ['before', 'after']) {
      mkdirSync(join(root, side));
      writeFileSync(
        join(root, side, 'world.edl'),
        'entity gate {}\ninclude "change.edl"'
      );
      writeFileSync(
        join(root, side, 'change.edl'),
        'override gate { pos { x: 1 } }'
      );
    }
    const args = ['compare', '--check', 'before/world.edl', 'after/world.edl'];
    writeFileSync(
      join(root, 'after/change.edl'),
      '\n\noverride gate { pos { x: 1 } }'
    );
    expect(captureCli([...args, '--include-provenance'], root).code).toBe(0);
    writeFileSync(
      join(root, 'after/world.edl'),
      'entity gate { pos { x: 1 } }'
    );
    const normal = captureCli(args, root);
    expect(normal.code).toBe(0);
    expect(normal.stdout).toContain('Provenance');
    expect(normal.stdout).toContain('Override gate');
    const strict = captureCli(
      [...args, '--include-provenance', '--json'],
      root
    );
    expect(strict.code).toBe(1);
    expect(JSON.parse(strict.stdout).provenance).toMatchObject([
      { component: 'pos', name: 'gate', property: 'x' }
    ]);
    writeFileSync(
      join(root, 'after/world.edl'),
      'entity gate {}\noverride gate { pos { x: 1 } }'
    );
    expect(captureCli([...args, '--include-provenance'], root).code).toBe(1);
  });

  test('each side selects its own roots and catalogue without materialising defaults', () => {
    const root = makeTemp();
    for (const side of ['a', 'b']) {
      mkdirSync(join(root, side));
      writeFileSync(
        join(root, side, 'edl.json'),
        JSON.stringify({
          catalogue: 'components.json',
          entries: ['world.edl'],
          roots: { shared: '.' }
        })
      );
      writeFileSync(join(root, side, 'world.edl'), 'include "shared:gate.edl"');
      writeFileSync(join(root, side, 'gate.edl'), 'entity gate { health {} }');
      writeFileSync(
        join(root, side, 'components.json'),
        JSON.stringify({
          components: [
            {
              columns: [
                { default: side === 'a' ? 10 : 20, name: 'max', type: 'int' }
              ],
              name: 'health'
            }
          ],
          version: 1
        })
      );
    }
    writeFileSync(join(root, 'external.edl'), 'include "shared:gate.edl"');
    const args = [
      'compare',
      '--check',
      '--left-project',
      'a/edl.json',
      'external.edl',
      'b'
    ];
    const normal = captureCli(args, root);
    expect(normal.code).toBe(0);
    expect(normal.stdout).toContain('health.columns.max.default  10 → 20');
    const strict = captureCli([...args, '--include-catalogue', '--json'], root);
    expect(strict.code).toBe(1);
    expect(JSON.parse(strict.stdout).entities.changed).toEqual([]);
    expect(
      captureCli(
        [
          'compare',
          '--check',
          '--include-catalogue',
          'a',
          '--right-project=b/edl.json',
          'external.edl'
        ],
        root
      ).code
    ).toBe(1);
    expect(captureCli([...args, '--no-config'], root).code).toBe(2);
    writeFileSync(
      join(root, 'b/edl.json'),
      JSON.stringify({ entries: ['world.edl'], roots: { shared: '.' } })
    );
    expect(captureCli(args, root).code).toBe(0);
    const missing = captureCli([...args, '--include-catalogue'], root);
    expect(missing.code).toBe(2);
    expect(missing.stderr).toContain('right');
  });
});

test('reports changed earlier assignments even when an Override wins on both sides', () => {
  const result = compareEntries(
    { text: 'entity gate { pos { x: 2 } }\noverride gate { pos { x: 7 } }' },
    { text: 'entity gate { pos { x: 3 } }\noverride gate { pos { x: 7 } }' }
  );
  expect(result.hasDifferences).toBe(false);
  expect(result.provenance).toHaveLength(1);
  expect(result.provenance[0]?.from[0]?.assignment).toEqual({
    present: true,
    value: 2
  });
  expect(formatComparisonText(result)).toContain(' = 3');
});

test('tracks the earlier value of a supplier when a whole Component is referenced', () => {
  const result = compareEntries(
    {
      text: 'entity gate { pos { x: 5 } }\nentity display { bag { value: $gate.pos } }'
    },
    {
      text: 'entity gate { pos { x: 5 } }\nentity display { bag { value: $gate.pos } }\noverride gate { pos { x: 6 } }'
    }
  );
  const display = result.entities.changed.find(c => c.name === 'display')!;
  expect(display.changes[0]?.elements).toMatchObject([
    {
      path: ['x'],
      rightEarlier: [{ kind: 'entity', name: 'gate' }],
      rightOrigin: { kind: 'override', name: 'gate' }
    }
  ]);
});

test('an Atom-only edit counts for CI, with quoted text kept distinct from a Reference', () => {
  const result = compareEntries(
    { text: 'atom unused { bag { items: [$unknown] } }' },
    { text: 'atom unused { bag { items: ["$unknown"] } }' }
  );
  expect(result.hasDifferences).toBe(true);
  expect(formatComparisonText(result)).toContain('[$unknown] → ["$unknown"]');
});

test('catalogues compare normalised flags and column order but ignore Component order', () => {
  const root = makeTemp();
  const col = { name: 'id_ref', type: 'eid' };
  const title = { name: 'title', type: 'string' };
  const other = { columns: [], name: 'empty' };
  for (const dir of ['a', 'b']) {
    mkdirSync(join(root, dir));
    writeFileSync(
      join(root, dir, 'edl.json'),
      JSON.stringify({ catalogue: 'cat.json', entries: ['world.edl'] })
    );
    writeFileSync(join(root, dir, 'world.edl'), 'entity gate {}');
  }
  const check = (columns: object[]) => {
    writeFileSync(
      join(root, 'a/cat.json'),
      JSON.stringify({
        components: [{ columns: [col, title], name: 'gate' }, other],
        version: 1
      })
    );
    writeFileSync(
      join(root, 'b/cat.json'),
      JSON.stringify({
        components: [other, { columns, name: 'gate' }],
        version: 1
      })
    );
    return captureCli(
      ['compare', '--include-catalogue', '--check', 'a', 'b'],
      root
    );
  };
  expect(check([{ ...col, on_delete: 'restrict' }, title]).code).toBe(0);
  expect(check([col, { ...title, case_insensitive: true }]).stdout).toContain(
    'case_insensitive'
  );
  expect(check([title, col]).code).toBe(1);
  expect(check([{ ...col, unknown: true }, title]).code).toBe(2);
});

test('entry filenames are labels, but moving an included assignment changes Provenance', () => {
  const root = makeTemp();
  const text = 'entity gate { pos { x: 2 } }\nentity empty {}';
  for (const file of ['one.edl', 'two.edl', 'base.edl']) {
    writeFileSync(join(root, file), text);
  }
  const args = [
    'compare',
    '--check',
    '--include-provenance',
    '--no-config',
    'one.edl',
    'two.edl'
  ];
  expect(captureCli(args, root).code).toBe(0);
  writeFileSync(join(root, 'two.edl'), 'include "one.edl"');
  expect(captureCli(args, root).code).toBe(0);
  writeFileSync(join(root, 'two.edl'), 'include "base.edl"');
  expect(captureCli(args, root).code).toBe(1);
});

test('traces unchanged values through lists, maps and whole Component References', () => {
  const door =
    'entity door { link { one: $gate.pos.x many: [$gate.pos.x, { nested: $gate.pos.x }] all: $gate.pos } }';
  const result = compareEntries(
    { text: 'entity gate { pos { x: 2 } }\n' + door },
    { text: 'entity gate {}\noverride gate { pos { x: 2 } }\n' + door }
  );
  expect(result.hasDifferences).toBe(false);
  const changes = result.provenance.filter(d => d.name === 'door');
  expect(changes.map(d => d.property)).toEqual(['all', 'many', 'one']);
  const many = changes.find(d => d.property === 'many')!;
  expect(many.to.slice(1)).toMatchObject([
    { kind: 'override', path: ['0'], via: ['$gate.pos.x'] },
    { kind: 'override', path: ['1', 'nested'], via: ['$gate.pos.x'] }
  ]);
  expect(formatComparisonText(result)).toContain('link.many');
});
