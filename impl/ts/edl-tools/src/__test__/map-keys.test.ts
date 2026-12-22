import { describe, expect, test } from 'bun:test';

import { findDuplicateMapKeys } from '../map-keys';

describe('findDuplicateMapKeys', () => {
  test('reports repeated keys in component property maps with related first site', () => {
    const source = `entity a {
  bag {
    data: { x: 1, y: 2, x: 3 }
  }
}
`;
    const warnings = findDuplicateMapKeys(source, 'world.edl');
    expect(warnings).toEqual([
      {
        column: 25,
        kind: 'duplicate_map_key',
        line: 3,
        message: "Map repeats key 'x'.",
        related: [{ column: 13, line: 3, source: 'world.edl' }],
        severity: 'warning',
        source: 'world.edl'
      }
    ]);
  });

  test('matches quoted and unquoted spellings of the same key and nested maps', () => {
    const source = `entity a {
  bag {
    data: [
      { "k": 1 'k': 2 }
      { inner: { a: 1 a: 2 } }
    ]
  }
}
`;
    const warnings = findDuplicateMapKeys(source, 'test.edl');
    expect(warnings.map(w => [w.line, w.column, w.message])).toEqual([
      [4, 16, "Map repeats key 'k'."],
      [5, 23, "Map repeats key 'a'."]
    ]);
  });

  test('detects duplicate keys inside def json defaults', () => {
    const source = `def bag {
  data: json default { a: 1, a: 2 }
  note: string default "{ a: 1, a: 2 }"
}
`;
    const warnings = findDuplicateMapKeys(source, 'defs.edl');
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.line).toBe(2);
    expect(warnings[0]?.column).toBe(30);
  });

  test('ignores comments and string literals and counts Unicode code points', () => {
    const source = `# { a: 1, a: 2 }
entity a {
  bag {
    label: "{ a: 1, a: 2 }"
    data: { "😀": 1, "😀": 2 }
  }
}
`;
    const warnings = findDuplicateMapKeys(source, 'uni.edl');
    expect(warnings).toHaveLength(1);
    // `    data: { "😀": 1, ` is 20 code points (emoji is 1 code point, 2 UTF-16 units)
    expect(warnings[0]?.line).toBe(5);
    expect(warnings[0]?.column).toBe(21);
    expect(warnings[0]?.related).toEqual([
      { column: 13, line: 5, source: 'uni.edl' }
    ]);
  });
});
