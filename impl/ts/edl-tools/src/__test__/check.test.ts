import { describe, expect, setSystemTime, test } from 'bun:test';

import { defineComponent, s } from '@odgn/ecs/component';
import {
  exportCatalogue,
  parseCatalogue,
  type Component
} from '@odgn/ecs/store';
import { createWorld } from '@odgn/ecs/world';

import { checkEntry } from '../check';

const positionDef = defineComponent({
  id: 'position',
  schema: {
    x: s.int().default(0),
    y: s.int().optional()
  }
});

const labelDef = defineComponent({
  id: 'label',
  schema: {
    slug: s.string().unique().caseInsensitive().optional(),
    title: s.string()
  }
});

const linkDef = defineComponent({
  id: 'link',
  schema: {
    to: s.entityId().optional()
  }
});

const bagDef = defineComponent({
  id: 'bag',
  schema: {
    data: s.json().optional()
  }
});

const tagDef = defineComponent({
  id: 'tag',
  schema: {}
});

const ALL_CDEFS = [positionDef, labelDef, linkDef, bagDef, tagDef];
const CATALOGUE: Component[] = parseCatalogue(
  exportCatalogue(ALL_CDEFS)
).components;

describe('edl check error equivalence with empty-World Build', () => {
  const cases: { expectOk: boolean; name: string; text: string }[] = [
    {
      expectOk: true,
      name: 'valid entities, atoms, overrides and symbolic references',
      text: `
atom gate {
  position { x: 10 y: 20 }
  label { title: "Gate" }
}
entity north : gate {
  label { slug: "north" }
}
override north {
  position { x: 15 }
}
entity marker {
  position { x: $north.position.x }
  link { to: $north }
}
entity {
  tag {}
}
`
    },
    {
      expectOk: true,
      name: 'self-referencing entity and whole-number float in int',
      text: `
entity self {
  position { x: 2.0 y: null }
  link { to: $self }
}
`
    },
    {
      expectOk: true,
      name: 'compatible def redefinition over catalogue',
      text: `
def position {
  x: int not null default 0
  y: int
  z: int default 5
}
entity a {
  position { x: 1 z: 2 }
}
`
    },
    {
      expectOk: true,
      name: 'raw eid within allocated Build range (warning only)',
      text: `
entity a {}
entity b { link { to: 1 } }
`
    },
    {
      expectOk: true,
      name: 'unused atom with invalid component and value (warning only)',
      text: `
atom unused {
  ghost { a: 1 }
  position { x: "wrong" }
}
entity a {}
`
    },
    {
      expectOk: true,
      name: 'repeated key in a map literal (warning only)',
      text: `
entity a {
  bag { data: { k: 1, k: 2 } }
}
`
    },
    {
      expectOk: true,
      name: 'unused def column with invalid default (warning only)',
      text: `
def unused_bad {
  n: int default "nope"
}
entity a {}
`
    },
    {
      expectOk: true,
      name: 'null values in a unique column do not collide',
      text: `
entity a { label { title: "A" slug: null } }
entity b { label { title: "B" slug: null } }
`
    },
    {
      expectOk: false,
      name: 'syntax error',
      text: 'entity a { position { x: } }'
    },
    {
      expectOk: false,
      name: 'duplicate entity name',
      text: 'entity a {}\nentity a {}'
    },
    {
      expectOk: false,
      name: 'duplicate def block',
      text: 'def custom { n: int }\ndef custom { n: int }\nentity a {}'
    },
    {
      expectOk: false,
      name: 'override targeting missing entity',
      text: 'override nope { tag {} }'
    },
    {
      expectOk: false,
      name: 'override conflict on same property',
      text: `
entity a { position { x: 1 } }
override a { position { x: 2 } }
override a { position { x: 3 } }
`
    },
    {
      expectOk: false,
      name: 'unknown atom base on unused atom',
      text: 'atom unused : missing {}\nentity a {}'
    },
    {
      expectOk: false,
      name: 'extending an entity instead of an atom',
      text: 'entity a {}\nentity b : a {}'
    },
    {
      expectOk: false,
      name: 'circular atom inheritance',
      text: 'atom a : b {}\natom b : a {}\nentity e : a {}'
    },
    {
      expectOk: false,
      name: 'unknown reference',
      text: 'entity a { link { to: $ghost } }'
    },
    {
      expectOk: false,
      name: 'missing component on reference path',
      text: 'entity a {}\nentity b { position { x: $a.position.x } }'
    },
    {
      expectOk: false,
      name: 'missing property on reference path',
      text: 'entity a { position { x: 1 } }\nentity b { position { x: $a.position.z } }'
    },
    {
      expectOk: false,
      name: 'circular reference path',
      text: `
entity a { position { x: $b.position.x } }
entity b { position { x: $a.position.x } }
`
    },
    {
      expectOk: false,
      name: 'invalid was rename while old name still exists',
      text: 'entity old {}\nentity next was old {}'
    },
    {
      expectOk: false,
      name: 'unknown component with catalogue',
      text: 'entity a { mystery { v: 1 } }'
    },
    {
      expectOk: false,
      name: 'unknown property on known component',
      text: 'entity a { position { typo: 1 } }'
    },
    {
      expectOk: false,
      name: 'missing required property with no default',
      text: 'entity a { label {} }'
    },
    {
      expectOk: false,
      name: 'explicit null on required property',
      text: 'entity a { label { title: null } }'
    },
    {
      expectOk: false,
      name: 'wrong value type for property',
      text: 'entity a { position { x: "not-an-int" } }'
    },
    {
      expectOk: false,
      name: 'unsafe integer in json property',
      text: 'entity a { bag { data: 9007199254740992 } }'
    },
    {
      expectOk: false,
      name: 'reserved column id in def block',
      text: 'def bad { id: int }\nentity a {}'
    },
    {
      expectOk: false,
      name: 'unknown column type in def block',
      text: 'def bad { n: bogus }\nentity a {}'
    },
    {
      expectOk: false,
      name: 'incompatible def change over catalogue (type change)',
      text: 'def position { x: string }\nentity a {}'
    },
    {
      expectOk: false,
      name: 'incompatible def change over catalogue (add required column without default)',
      text: 'def position {\n  x: int not null default 0\n  y: int\n  z: int not null\n}\nentity a {}'
    },
    {
      expectOk: false,
      name: 'bad default on added column when redefining catalogue component',
      text: 'def position {\n  x: int not null default 0\n  y: int\n  z: int default "oops"\n}\nentity a {}'
    },
    {
      expectOk: false,
      name: 'used def column with invalid default fails when omitted',
      text: 'def bad { n: int default "nope" }\nentity a { bad {} }'
    },
    {
      expectOk: false,
      name: 'unique conflict with case-insensitive ASCII folding',
      text: `
entity a { label { title: "A" slug: "North" } }
entity b { label { title: "B" slug: "north" } }
`
    },
    {
      expectOk: false,
      name: 'unique conflict between symbolic Reference and matching raw Build ID',
      text: `
def ref_code { target: eid is_unique }
entity a {}
entity b { ref_code { target: $a } }
entity c { ref_code { target: 1 } }
`
    },
    {
      expectOk: false,
      name: 'raw eid out of allocated Build range fails',
      text: 'entity a { link { to: 99 } }'
    },
    {
      expectOk: false,
      name: 'non-positive raw eid fails',
      text: 'entity a { link { to: 0 } }'
    },
    {
      expectOk: false,
      name: 'entity setting reserved edl_definition component fails',
      text: 'entity a { edl_definition { name: "x" } }'
    },
    {
      expectOk: false,
      name: 'anonymous entity with invalid property fails',
      text: 'entity { position { x: "bad" } }'
    }
  ];

  for (const c of cases) {
    test(c.name, async () => {
      const checked = checkEntry({ catalogue: CATALOGUE, text: c.text });

      const world = await createWorld(ALL_CDEFS);
      let buildOk = true;
      try {
        world.executeEDL(c.text);
      } catch {
        buildOk = false;
      } finally {
        await world.close();
      }

      expect(buildOk).toBe(c.expectOk);
      expect(checked.ok).toBe(buildOk);
    });
  }
});

describe('edl check diagnostics, Provenance and warnings', () => {
  test('uses Provenance to point to Override and records earlier history in related', () => {
    const files: Record<string, string> = {
      '/proj/base.edl': 'atom gate {\n  position { x: 1 }\n}\n',
      '/proj/world.edl':
        'include "base.edl"\nentity north : gate {\n  position { x: 2 }\n}\noverride north {\n  position { x: "bad" }\n}\n'
    };
    const result = checkEntry({
      catalogue: CATALOGUE,
      path: '/proj/world.edl',
      readFile: f => {
        const text = files[f];
        if (text === undefined) {
          throw new Error('ENOENT');
        }
        return text;
      }
    });

    expect(result.ok).toBe(false);
    expect(result.diagnostics).toHaveLength(1);
    const [diag] = result.diagnostics;
    expect(diag).toMatchObject({
      column: 14,
      kind: 'invalid_value',
      line: 6,
      name: 'north',
      path: ['position', 'x'],
      severity: 'error',
      source: '/proj/world.edl'
    });
    expect(diag?.related).toEqual([
      { column: 14, line: 2, source: '/proj/base.edl' },
      { column: 14, line: 3, source: '/proj/world.edl' }
    ]);
  });

  test('warns on compatible def redefinition and uses the new definition', () => {
    const result = checkEntry({
      catalogue: CATALOGUE,
      text: `def position {
  x: int not null default 0
  y: int
  z: int default 10
}
entity a { position { x: 1 z: 2 } }
`
    });
    expect(result.ok).toBe(true);
    expect(result.diagnostics).toHaveLength(1);
    expect(result.diagnostics[0]).toMatchObject({
      kind: 'compatible_schema_change',
      path: ['position'],
      severity: 'warning'
    });
  });

  test('warns on raw eid in range and reports error when out of range', () => {
    const inRange = checkEntry({
      catalogue: CATALOGUE,
      text: 'entity a {}\nentity b { link { to: 1 } }\n'
    });
    expect(inRange.ok).toBe(true);
    expect(inRange.diagnostics).toHaveLength(1);
    expect(inRange.diagnostics[0]).toMatchObject({
      kind: 'raw_eid_reference',
      name: 'b',
      path: ['link', 'to'],
      severity: 'warning'
    });
    expect(inRange.diagnostics[0]?.message).toContain('$name');

    const outOfRange = checkEntry({
      catalogue: CATALOGUE,
      text: 'entity a { link { to: 5 } }\n'
    });
    expect(outOfRange.ok).toBe(false);
    expect(outOfRange.diagnostics).toHaveLength(1);
    expect(outOfRange.diagnostics[0]).toMatchObject({
      kind: 'unknown_reference',
      severity: 'error'
    });
  });

  test('warns on unused Atom mistakes without failing partial Atom mixins', () => {
    const result = checkEntry({
      catalogue: CATALOGUE,
      text: `
atom partial_mixin {
  label { slug: "ok" }
}
atom broken_unused {
  position { x: "oops" nope: 1 }
  ghost { a: 1 }
  link { to: $missing }
}
entity a {}
`
    });
    expect(result.ok).toBe(true);
    expect(result.diagnostics.every(d => d.severity === 'warning')).toBe(true);
    expect(result.diagnostics.map(d => d.kind).sort()).toEqual([
      'invalid_value',
      'unknown_component',
      'unknown_property',
      'unknown_reference'
    ]);
    // partial_mixin omitted required `label.title` — must NOT warn on partial Atoms
    expect(result.diagnostics.some(d => d.name === 'partial_mixin')).toBe(
      false
    );
  });

  test('reports an inherited unused-Atom mistake once across a chain of unused Atoms', () => {
    const result = checkEntry({
      catalogue: CATALOGUE,
      text: `atom p { position { x: "bad" } }
atom q : p {}
atom r : q {}
entity a {}
`
    });
    expect(result.ok).toBe(true);
    expect(result.diagnostics).toHaveLength(1);
    expect(result.diagnostics[0]).toMatchObject({
      column: 21,
      kind: 'invalid_value',
      line: 1,
      name: 'p',
      path: ['position', 'x'],
      severity: 'warning'
    });
  });

  test('without a catalogue, skips undeclared Components with a warning and still checks defs', () => {
    const result = checkEntry({
      text: `
def local_comp { n: int not null }
entity a {
  local_comp { n: "bad" }
  host_only { x: 1 }
}
entity b {
  host_only { x: 2 }
}
`
    });
    expect(result.ok).toBe(false);
    expect(
      result.diagnostics.filter(d => d.severity === 'error').map(d => d.kind)
    ).toEqual(['invalid_value']);
    // Emitted once per undeclared component name
    const skipped = result.diagnostics.filter(
      d => d.kind === 'unchecked_component'
    );
    expect(skipped).toHaveLength(1);
    expect(skipped[0]).toMatchObject({
      path: ['host_only'],
      severity: 'warning'
    });
  });

  test('reports first parse error in each reachable file and emits no semantic diagnostics', () => {
    const files: Record<string, string> = {
      '/proj/a.edl': 'entity a { position { x: } }\n',
      '/proj/b.edl': 'def bad { x: int y: int }\n',
      '/proj/c.edl': 'entity dup {}\nentity dup {}\n',
      '/proj/world.edl':
        'include "a.edl"\ninclude "b.edl"\ninclude "c.edl"\nentity ok { ghost {} }\n'
    };
    const result = checkEntry({
      catalogue: CATALOGUE,
      path: '/proj/world.edl',
      readFile: f => {
        const text = files[f];
        if (text === undefined) {
          throw new Error('ENOENT');
        }
        return text;
      }
    });

    expect(result.ok).toBe(false);
    expect(result.diagnostics).toHaveLength(2);
    expect(result.diagnostics.map(d => [d.source, d.kind])).toEqual([
      ['/proj/a.edl', 'syntax'],
      ['/proj/b.edl', 'syntax']
    ]);
  });

  test('stops descending at a file with a syntax error', () => {
    const files: Record<string, string> = {
      '/proj/broken.edl': 'entity bad { x }\n',
      '/proj/world.edl': 'include "broken.edl"\nentity main { y }\n'
    };
    const result = checkEntry({
      catalogue: CATALOGUE,
      path: '/proj/world.edl',
      readFile: f => {
        const text = files[f];
        if (text === undefined) {
          throw new Error('ENOENT');
        }
        return text;
      }
    });

    expect(result.ok).toBe(false);
    expect(result.diagnostics.map(d => [d.source, d.kind])).toEqual([
      ['/proj/world.edl', 'syntax']
    ]);
  });
});

const clockSource = (a: string, b: string, token = 'current_date') =>
  `def stamp { day: string is_unique default ${token} }
entity a { stamp { ${a} } }
entity b { stamp { ${b} } }`;
const checkClock = (a: string, b: string, token?: string) =>
  checkEntry({ text: clockSource(a, b, token) });

describe('clock-dependent uniqueness', () => {
  test('the same warning covers both possible Build outcomes', async () => {
    const text = clockSource('', 'day: "2026-12-22"');
    for (const day of ['2026-12-22', '2026-12-23']) {
      const world = await createWorld([]);
      try {
        setSystemTime(new Date(day + 'T12:00:00Z'));
        expect(checkEntry({ text }).diagnostics.map(d => d.kind)).toEqual([
          'clock_dependent_unique'
        ]);
        const build = () => world.executeEDL(text);
        if (day === '2026-12-22') {
          expect(build).toThrow();
        } else {
          expect(build).not.toThrow();
        }
      } finally {
        setSystemTime();
        await world.close();
      }
    }
  });
  test('warns for possible collisions in either order, including two omitted defaults', () => {
    for (const [a, b, token] of [
      ['', '', 'current_date'],
      ['day: "2026-12-22"', '', 'current_date'],
      ['', 'day: "2026-12-22"', 'current_date'],
      ['', 'day: "00:12:03.000"', 'current_time'],
      ['', 'day: "2026-12-22T00:12:03.000Z"', 'current_timestamp']
    ] as const) {
      const result = checkClock(a, b, token);
      expect(result.ok).toBe(true);
      expect(result.diagnostics).toMatchObject([
        { kind: 'clock_dependent_unique', line: 3, severity: 'warning' }
      ]);
      expect(result.diagnostics[0]?.related.some(r => r.line === 2)).toBe(true);
    }
  });
  test('ignores impossible dates and nulls but rejects equal explicit values', () => {
    for (const value of ['null', '"not a date"', '"2026-02-29"']) {
      expect(checkClock('', 'day: ' + value).diagnostics).toEqual([]);
    }
    expect(
      checkClock('day: "2026-12-22"', 'day: "2026-12-22"').diagnostics
    ).toMatchObject([{ kind: 'unique_conflict', severity: 'error' }]);
  });
});
