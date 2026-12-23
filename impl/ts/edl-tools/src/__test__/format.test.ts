import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { describe, expect, test } from 'bun:test';

import {
  composeEDL,
  isReference,
  type EDLComposition,
  type ReadOptions
} from '@odgn/ecs/edl';

import { FORMAT_MAX_LINE_WIDTH, formatEDL, formatWithPrinter } from '../format';
import { countCodePoints, parseTolerant } from '../tolerant-parser';

const REPO_ROOT = resolve(import.meta.dir, '../../../../..');
const EXAMPLES_EDL_DIR = join(REPO_ROOT, 'examples', 'edl');

const collectEdlFiles = (dir: string): string[] =>
  readdirSync(dir).flatMap(name => {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) {
      return collectEdlFiles(full);
    }
    return name.endsWith('.edl') ? [full] : [];
  });

/**
 * Strips `hash` and source `location`s from an `EDLComposition` so we can
 * assert that formatting preserves composed meaning identically.
 */
const stripHashAndLocations = (value: unknown): unknown => {
  if (isReference(value)) {
    return { __ref: value.path };
  }
  if (Array.isArray(value)) {
    return value.map(stripHashAndLocations);
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (k === 'hash' || k === 'location') {
        continue;
      }
      out[k] = stripHashAndLocations(v);
    }
    return out;
  }
  if (Object.is(value, -0)) {
    return '-0';
  }
  return value;
};

const assertIdempotentAndCommentsPreserved = (input: string) => {
  const originalComments = parseTolerant(input).comments.map(c => c.raw);
  const first = formatEDL(input, 'fixture.edl');
  expect(first.ok).toBe(true);
  if (!first.ok) {
    throw new Error(first.error.message);
  }
  const second = formatEDL(first.formatted, 'fixture.edl');
  expect(second.ok).toBe(true);
  if (!second.ok) {
    throw new Error(second.error.message);
  }
  expect(second.formatted).toBe(first.formatted);
  expect(second.changed).toBe(false);

  const formattedComments = parseTolerant(first.formatted).comments.map(
    c => c.raw
  );
  expect(formattedComments).toEqual(originalComments);
  return first.formatted;
};

const assertCompositionUnchanged = (
  beforeText: string,
  afterText: string,
  options?: ReadOptions
) => {
  const before: EDLComposition = composeEDL(beforeText, options);
  const after: EDLComposition = composeEDL(afterText, options);
  expect(stripHashAndLocations(after)).toEqual(stripHashAndLocations(before));
  return { after, before };
};

describe('formatEDL', () => {
  test('indents by two spaces, expands multi-line blocks with one property per line, and formats lists/maps', () => {
    const input = [
      'entity   gate  :  room   heavy   {',
      '    position {',
      '        x : 1   y : 2',
      '    }',
      '    bag {',
      '      items : [ 1  2 , 3 , ]',
      '      meta : { a : 1 , b : 2 , }',
      '    }',
      '}'
    ].join('\n');

    const formatted = assertIdempotentAndCommentsPreserved(input);
    expect(formatted).toBe(
      [
        'entity gate : room heavy {',
        '  position {',
        '    x: 1',
        '    y: 2',
        '  }',
        '  bag {',
        '    items: [1, 2, 3]',
        '    meta: { a: 1 b: 2 }',
        '  }',
        '}',
        ''
      ].join('\n')
    );
  });

  test('keeps a block on one line if written on one line and within 100 columns, and expands when over 100 columns', () => {
    // Exactly 100 columns: `entity a { c { text: "<73 chars>" } }`
    // Prefix `entity a { c { text: "` = 22, suffix `" } }` = 5 -> 73 chars = 100 total
    const fit73 = 'x'.repeat(73);
    const fitsInput = `entity a { c { text: "${fit73}" } }`;
    expect(fitsInput.length).toBe(FORMAT_MAX_LINE_WIDTH);
    const fitsOut = assertIdempotentAndCommentsPreserved(fitsInput);
    expect(fitsOut).toBe(`${fitsInput}\n`);

    // 101 columns: outer entity expands, inner component `  c { text: "<74 chars>" }` is 99 cols <= 100 so stays one line!
    const over74 = 'x'.repeat(74);
    const overInput = `entity a { c { text: "${over74}" } }`;
    expect(overInput.length).toBe(FORMAT_MAX_LINE_WIDTH + 1);
    const overOut = assertIdempotentAndCommentsPreserved(overInput);
    expect(overOut).toBe(
      ['entity a {', `  c { text: "${over74}" }`, '}', ''].join('\n')
    );

    // Inner component at exactly 100 columns (`  c { text: "<84 chars>" }` = 100 cols) stays one line
    const innerFit84 = 'x'.repeat(84);
    expect(`  c { text: "${innerFit84}" }`.length).toBe(FORMAT_MAX_LINE_WIDTH);
    expect(
      assertIdempotentAndCommentsPreserved(
        `entity a { c { text: "${innerFit84}" } }`
      )
    ).toBe(['entity a {', `  c { text: "${innerFit84}" }`, '}', ''].join('\n'));

    // Inner component at 101 columns (`  c { text: "<85 chars>" }` = 101 cols) expands too
    const huge85 = 'x'.repeat(85);
    expect(`  c { text: "${huge85}" }`.length).toBe(FORMAT_MAX_LINE_WIDTH + 1);
    const hugeOut = assertIdempotentAndCommentsPreserved(
      `entity a { c { text: "${huge85}" } }`
    );
    expect(hugeOut).toBe(
      ['entity a {', '  c {', `    text: "${huge85}"`, '  }', '}', ''].join(
        '\n'
      )
    );

    // Single-line def fits within 100 columns and expands when over 100 columns
    expect(assertIdempotentAndCommentsPreserved('def  p  {  x :  int  }')).toBe(
      'def p { x: int }\n'
    );
    const longDefault = 'd'.repeat(85);
    expect(
      assertIdempotentAndCommentsPreserved(
        `def p { x: string default ${longDefault} }`
      )
    ).toBe(
      ['def p {', `  x: string default ${longDefault}`, '}', ''].join('\n')
    );
  });

  test('counts list item commas and trailing comments toward the 100-column budget', () => {
    const a90 = 'a'.repeat(90);
    // Non-last list element: `      ["<90 × a>"],` would be 101 columns -> must expand
    const withCommaInput = [
      'def p { x: json }',
      'entity e {',
      '  p {',
      '    x: [',
      `      ["${a90}"],`,
      '      1',
      '    ]',
      '  }',
      '}',
      ''
    ].join('\n');
    const withCommaOut = assertIdempotentAndCommentsPreserved(withCommaInput);
    expect(withCommaOut).toBe(
      [
        'def p { x: json }',
        'entity e {',
        '  p {',
        '    x: [',
        '      [',
        `        "${a90}"`,
        '      ],',
        '      1',
        '    ]',
        '  }',
        '}',
        ''
      ].join('\n')
    );
    for (const line of withCommaOut.split('\n')) {
      expect(countCodePoints(line)).toBeLessThanOrEqual(FORMAT_MAX_LINE_WIDTH);
    }

    // Last list element (no trailing comma): `      ["<90 × a>"]` is exactly 100 columns -> stays on one line
    const lastElInput = [
      'def p { x: json }',
      'entity e {',
      '  p {',
      '    x: [',
      '      1,',
      `      ["${a90}"]`,
      '    ]',
      '  }',
      '}',
      ''
    ].join('\n');
    expect(assertIdempotentAndCommentsPreserved(lastElInput)).toBe(lastElInput);

    // Trailing same-line comment pushing a single-line block past 100 columns expands it
    const y70 = 'y'.repeat(70);
    const longTrailingInput = `atom a { p { x: "${y70}" } } # a long trailing comment here`;
    const longTrailingOut =
      assertIdempotentAndCommentsPreserved(longTrailingInput);
    expect(longTrailingOut).toBe(
      [
        'atom a {',
        `  p { x: "${y70}" }`,
        '} # a long trailing comment here',
        ''
      ].join('\n')
    );
    for (const line of longTrailingOut.split('\n')) {
      expect(countCodePoints(line)).toBeLessThanOrEqual(FORMAT_MAX_LINE_WIDTH);
    }

    // Short trailing comment within 100 columns keeps block on one line
    expect(
      assertIdempotentAndCommentsPreserved('atom a { p { x: 1 } } # short')
    ).toBe('atom a { p { x: 1 } } # short\n');
  });

  test('puts commas between list items and none between map pairs in expanded form', () => {
    const input = [
      'entity a {',
      '  data {',
      '    list: [',
      '      1',
      '      2,',
      '      3,',
      '    ]',
      '    map: {',
      '      first: 1,',
      '      "second key": 2,',
      '      third: 3,',
      '    }',
      '  }',
      '}'
    ].join('\n');

    const formatted = assertIdempotentAndCommentsPreserved(input);
    expect(formatted).toBe(
      [
        'entity a {',
        '  data {',
        '    list: [',
        '      1,',
        '      2,',
        '      3',
        '    ]',
        '    map: {',
        '      first: 1',
        '      "second key": 2',
        '      third: 3',
        '    }',
        '  }',
        '}',
        ''
      ].join('\n')
    );
  });

  test('reduces runs of blank lines to one and strips leading/trailing blank lines', () => {
    const input = [
      '',
      '',
      '# top comment',
      '',
      '',
      '',
      'atom a {',
      '',
      '',
      '  pos { x: 1 }',
      '',
      '',
      '  tag {}',
      '',
      '',
      '}',
      '',
      '',
      '',
      'entity b : a {}',
      '',
      ''
    ].join('\n');

    const formatted = assertIdempotentAndCommentsPreserved(input);
    expect(formatted).toBe(
      [
        '# top comment',
        '',
        'atom a {',
        '  pos { x: 1 }',
        '',
        '  tag {}',
        '}',
        '',
        'entity b : a {}',
        ''
      ].join('\n')
    );
  });

  test('keeps original spelling of strings, quotes, escapes, numbers, and multiline strings untouched', () => {
    const input = [
      'atom "base room" {}',
      'entity other { meta { single: "from other" } }',
      'entity "my gate" was \'old gate\' : "base room" {',
      '  meta {',
      String.raw`    single: 'it\'s a\ntest'`,
      String.raw`    dbl: "quoted \"text\" and \\ slash"`,
      '    multi: "line 1',
      '    indented # not a comment',
      'line 3"',
      '    negZero: -0',
      '    padded: 007',
      '    precise: 1.500',
      '    ref: $other.meta.single',
      '  }',
      '}'
    ].join('\n');

    const formatted = assertIdempotentAndCommentsPreserved(input);
    expect(formatted).toBe(`${input}\n`);
    assertCompositionUnchanged(input, formatted);
  });

  test('keeps comments in every grammar position, remains idempotent, and preserves Composition', () => {
    const input = [
      '# file header',
      '',
      '# before include',
      'include "shared.edl" # inline include',
      '',
      'def note # def header comment',
      '{ # after def open brace',
      '  # before col 1',
      '  title # before col colon',
      '  : # after col colon',
      '  string not null default "a # b" # trailing col comment',
      '  # between cols',
      '  meta: json null is_unique default { # open json default',
      '    # inside json default',
      '    a: 1, # pair comment',
      '    b: [ # open json array',
      '      1, # item 1',
      '      2 # item 2',
      '    ] # after json array',
      '  } # after json default',
      '  # trailing inside def',
      '} # after def close brace',
      '',
      'atom base # after atom name',
      '  : # after bases colon',
      '  parent1 # after base 1',
      '  parent2 # after base 2',
      '{ # after atom open brace',
      '  # before comp',
      '  comp # between comp name and brace',
      '  { # after comp open brace',
      '    # before prop',
      '    x # before prop colon',
      '    : # after prop colon',
      '    [ # after array open',
      '      # before el 1',
      '      1 # after el 1 before comma',
      '      , # after comma',
      '      2, # after el 2',
      '      # trailing inside array',
      '    ] # after array close',
      '    y: { # after map open',
      '      # before map key',
      '      k # before map colon',
      '      : # after map colon',
      '      "v" # after map value',
      '      , # after removed map comma',
      '      # trailing inside map',
      '    } # after map close',
      '    # trailing inside comp',
      '  } # after comp close',
      '  empty { # comment inside empty comp',
      '    # keeps it expanded',
      '  }',
      '  # trailing inside atom',
      '} # after atom close',
      '',
      'entity # comment between anonymous entity and brace',
      '{',
      '  tag {} # inline on empty comp',
      '}',
      '',
      '# trailing file comment'
    ].join('\n');

    const formatted = assertIdempotentAndCommentsPreserved(input);
    // Re-parse with the core parser (via formatEDL second pass) already succeeded;
    // verify the formatted text still has valid EDL, zero comment loss, and
    // identical Composition (apart from hash and locations).
    expect(formatted).toContain('# file header');
    expect(formatted).toContain('# trailing file comment');
    expect(formatted).toContain('default "a # b" # trailing col comment');
    expect(formatted).toContain('1, # after el 1 before comma');
    expect(formatted).not.toContain('"v",');
    const { after, before } = assertCompositionUnchanged(input, formatted, {
      path: '/virtual/main.edl',
      readFile: () => 'atom parent1 {}\natom parent2 {}\n'
    });
    expect(after.hash).not.toBe(before.hash);
  });

  test('preserves Composition output apart from hash and source locations', () => {
    const unformatted = [
      'def   position  {',
      '  x :   int   not   null   default 0',
      '  y : int   default 0',
      '}',
      'def   bag  {  items : json   default { a : 1 , b : [ 1 2 ] }  }',
      '',
      'atom  room  {  position { x: 0   y: 0 }  }',
      'entity  hall  :  room  {',
      '  position{x:10  y:20}',
      '  bag{items:{k:"hello\nworld", nums:[1 2, 3,]}}',
      '}',
      'override  hall  {  position { x : 15 }  }',
      'entity  marker  {  position { x: $hall.position.x   y: -0 }  }',
      'entity { position { x: 1 y: 2 } }'
    ].join('\n');

    const formatted = assertIdempotentAndCommentsPreserved(unformatted);
    const { after, before } = assertCompositionUnchanged(
      unformatted,
      formatted
    );
    expect(after.hash).not.toBe(before.hash);
  });

  test('examples/edl files are already canonically formatted and idempotent', () => {
    const files = collectEdlFiles(EXAMPLES_EDL_DIR);
    expect(files.length).toBeGreaterThanOrEqual(3);
    for (const file of files) {
      const text = readFileSync(file, 'utf8');
      const res = formatEDL(text, file);
      expect(res.ok, `${file} failed to format`).toBe(true);
      if (res.ok) {
        expect(res.formatted, `${file} is not canonically formatted`).toBe(
          text
        );
        expect(res.changed).toBe(false);
      }
    }
  });

  test('leaves input with syntax errors untouched and returns core syntax diagnostic', () => {
    const broken = 'entity a {\n  c { x: }\n}\n';
    const res = formatEDL(broken, 'broken.edl');
    expect(res.ok).toBe(false);
    expect(res.changed).toBe(false);
    expect(res.formatted).toBe(broken);
    if (!res.ok) {
      expect(res.error.kind).toBe('syntax');
      expect(res.error.source).toBe('broken.edl');
      expect(res.error.line).toBe(2);
      expect(res.error.column).toBe(10);
    }
  });

  test('formats empty or whitespace-only files to empty string and comment-only files cleanly', () => {
    expect(formatEDL('')).toEqual({ changed: false, formatted: '', ok: true });
    expect(formatEDL('   \n\n\t\n')).toEqual({
      changed: true,
      formatted: '',
      ok: true
    });
    expect(formatEDL('\n# only a comment\n\n')).toEqual({
      changed: true,
      formatted: '# only a comment\n',
      ok: true
    });
  });

  test('uses the first structural line ending and leaves multiline strings untouched', () => {
    for (const [outer, inner] of [
      ['\r\n', '\n'],
      ['\n', '\r\n']
    ] as const) {
      const literal = `"line 1${inner}line 2"`;
      const input = `entity a { note { text: ${literal} }${outer}}${inner}`;
      const formatted = assertIdempotentAndCommentsPreserved(input);
      expect(formatted).toBe(
        ['entity a {', '  note {', `    text: ${literal}`, '  }', '}', ''].join(
          outer
        )
      );
      assertCompositionUnchanged(input, formatted);
    }
    expect(
      assertIdempotentAndCommentsPreserved('# "quoted\r\n\r\nentity   a{}')
    ).toBe('# "quoted\r\n\r\nentity a {}\r\n');
    expect(assertIdempotentAndCommentsPreserved('entity   a{}')).toBe(
      'entity a {}\n'
    );
  });

  test('refuses unparseable output, changed values, lost occurrences and missing comments', () => {
    for (const [input, candidate] of [
      ['entity a {}', 'entity a {'],
      ['override a { c { x: $b } }', 'override a { c { x: "$b" } }'],
      [
        'entity a { c { x: { location: 1 } } }',
        'entity a { c { x: { location: 2 } } }'
      ],
      ['entity a { c { x: 1 x: 2 } }', 'entity a { c { x: 2 } }'],
      ['entity a {} # keep', 'entity a {}']
    ] as const) {
      const result = formatWithPrinter(input, 'unsafe.edl', () => candidate);
      expect(result).toMatchObject({
        changed: false,
        error: { kind: 'format_mismatch', source: 'unsafe.edl' },
        formatted: input,
        ok: false
      });
    }
  });
});
