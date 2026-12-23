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
  test('moving declarations to different lines or files is not a difference', () => {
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
