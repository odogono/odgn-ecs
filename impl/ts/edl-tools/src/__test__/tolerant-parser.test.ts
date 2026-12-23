import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

import { describe, expect, test } from 'bun:test';

import { isReference } from '@odgn/ecs/edl';
import { parseNodes } from '@odgn/ecs/internal/edl';

import { formatEDL } from '../format';
import {
  parseTolerant,
  tolerantToEDLNodes,
  type BlockDeclaration,
  type ComponentDefDeclaration,
  type ReferenceValueNode
} from '../tolerant-parser';

const REPO_ROOT = resolve(import.meta.dir, '../../../../..');
const CORPUS_DIR = join(REPO_ROOT, 'corpus');

const EDL_KEYS = new Set([
  'build',
  'compose',
  'edl',
  'migrate',
  'parse',
  'preflight'
]);

type CorpusEdlEntry = {
  label: string;
  text: string;
};

const collectJsonFiles = (dir: string): string[] =>
  readdirSync(dir).flatMap(name => {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) {
      return collectJsonFiles(full);
    }
    return name.endsWith('.json') ? [full] : [];
  });

const collectEdlEntries = (
  value: unknown,
  rel: string,
  path: string,
  entries: CorpusEdlEntry[]
) => {
  if (Array.isArray(value)) {
    value.forEach((item, idx) =>
      collectEdlEntries(item, rel, `${path}[${idx}]`, entries)
    );
    return;
  }
  if (!value || typeof value !== 'object') {
    return;
  }
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    const nextPath = path ? `${path}.${key}` : key;
    if (typeof child === 'string') {
      if (EDL_KEYS.has(key) || key.endsWith('.edl')) {
        entries.push({ label: `${rel}:${nextPath}`, text: child });
      }
    } else {
      collectEdlEntries(child, rel, nextPath, entries);
    }
  }
};

const extractCorpusEdlSources = (): CorpusEdlEntry[] => {
  const entries: CorpusEdlEntry[] = [];
  for (const file of collectJsonFiles(CORPUS_DIR).sort()) {
    const rel = relative(REPO_ROOT, file);
    const data = JSON.parse(readFileSync(file, 'utf8')) as unknown;
    collectEdlEntries(data, rel, '', entries);
  }
  return entries;
};

/**
 * Normalises parsed EDL nodes for deep structural equality, including
 * `EDLReference` identity, paths, locations, `Object.create(null)` maps,
 * and `-0` vs `0`.
 */
const normalizeForCompare = (
  value: unknown,
  stripLocations = false
): unknown => {
  if (isReference(value)) {
    return stripLocations
      ? { __ref: value.path }
      : { __ref: value.path, location: value.location };
  }
  if (Array.isArray(value)) {
    return value.map(item => normalizeForCompare(item, stripLocations));
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (stripLocations && k === 'location') {
        continue;
      }
      if (stripLocations && k === 'bases' && Array.isArray(v)) {
        out[k] = v.map(loc =>
          loc && typeof loc === 'object' && 'source' in loc
            ? { source: (loc as { source: unknown }).source }
            : normalizeForCompare(loc, true)
        );
        continue;
      }
      if (v !== undefined) {
        out[k] = normalizeForCompare(v, stripLocations);
      }
    }
    return out;
  }
  if (Object.is(value, -0)) {
    return '-0';
  }
  return value;
};

describe('tolerant EDL parser', () => {
  test('agrees with the core parser on every valid EDL source in corpus/ and handles every invalid one without throwing', () => {
    const entries = extractCorpusEdlSources();
    expect(entries.length).toBeGreaterThan(100);

    let validCount = 0;
    let invalidCount = 0;

    for (const { label, text } of entries) {
      let coreNodes: unknown;
      let coreValid = false;
      try {
        coreNodes = parseNodes(text, label);
        coreValid = true;
      } catch {
        coreValid = false;
      }

      const doc = parseTolerant(text, label);
      expect(doc.source).toBe(text);

      if (coreValid) {
        validCount++;
        expect(doc.errors, `unexpected tolerant errors for ${label}`).toEqual(
          []
        );
        const tolerantNodes = tolerantToEDLNodes(doc, label);
        expect(
          normalizeForCompare(tolerantNodes),
          `mismatch vs core parser for ${label}`
        ).toEqual(normalizeForCompare(coreNodes));

        // Also verify every valid corpus EDL formats cleanly, is idempotent,
        // and preserves parsed structure.
        const first = formatEDL(text, label);
        expect(first.ok, `formatEDL failed on valid corpus ${label}`).toBe(
          true
        );
        if (first.ok) {
          const second = formatEDL(first.formatted, label);
          expect(second.ok).toBe(true);
          if (second.ok) {
            expect(
              second.formatted,
              `formatter not idempotent for ${label}`
            ).toBe(first.formatted);
          }
          const reparsed = parseNodes(first.formatted, label);
          expect(
            normalizeForCompare(reparsed, true),
            `formatter altered parsed AST for ${label}`
          ).toEqual(normalizeForCompare(coreNodes, true));
        }
      } else {
        invalidCount++;
        expect(
          doc.errors.length,
          `expected tolerant parser to record error for invalid ${label}`
        ).toBeGreaterThan(0);
      }
    }

    expect(validCount).toBeGreaterThan(100);
    expect(invalidCount).toBeGreaterThan(15);
  });

  test('tracks exact 0-based offsets, 1-based lines, and Unicode code point columns', () => {
    const source = [
      '# header 😀',
      'entity gate {',
      '  label { title: "héllo 😀" x: $other.pos.0 }',
      '}'
    ].join('\n');

    const doc = parseTolerant(source, 'test.edl');
    expect(doc.errors).toEqual([]);
    expect(doc.comments).toHaveLength(1);
    expect(doc.comments[0]!.raw).toBe('# header 😀');
    expect(doc.comments[0]!.range.start).toEqual({
      column: 1,
      line: 1,
      offset: 0
    });
    // `# header 😀` has 10 code points (`#`, space, `header`, space, emoji)
    expect(doc.comments[0]!.range.end).toEqual({
      column: 11,
      line: 1,
      offset: '# header 😀'.length
    });

    const entity = doc.declarations[0] as BlockDeclaration;
    expect(entity.kind).toBe('entity');
    expect(entity.name?.value).toBe('gate');
    const propX = entity.components[0]!.properties[1]!;
    expect(propX.name.value).toBe('x');
    // Line 3: `  label { title: "héllo 😀" x: $other.pos.0 }`
    // Prefix before `x`: `  label { title: "héllo 😀" ` -> 27 code points, so column 28
    expect(propX.name.range.start.line).toBe(3);
    expect(propX.name.range.start.column).toBe(28);
    const ref = propX.value as ReferenceValueNode;
    expect(ref.kind).toBe('reference');
    expect(ref.path).toBe('$other.pos.0');
    expect(ref.segments).toEqual(['other', 'pos', '0']);
    expect(ref.range.start.column).toBe(31);
  });

  test('recovers partial declarations, components, properties, and references on broken input', () => {
    // Half-typed entity with missing value and unclosed braces followed by valid entity
    const source = [
      'entity alpha : base {',
      '  pos {',
      '    x: 1',
      '    y: $gate.',
      '  }',
      'entity beta {',
      '  tag {}',
      '}'
    ].join('\n');

    const doc = parseTolerant(source, 'broken.edl');
    expect(doc.source).toBe(source);
    expect(doc.errors.length).toBeGreaterThan(0);
    expect(doc.declarations).toHaveLength(2);

    const alpha = doc.declarations[0] as BlockDeclaration;
    expect(alpha.kind).toBe('entity');
    expect(alpha.name?.value).toBe('alpha');
    expect(alpha.bases?.bases.map(b => b.value)).toEqual(['base']);
    expect(alpha.components).toHaveLength(1);
    expect(alpha.components[0]!.properties).toHaveLength(2);
    const yProp = alpha.components[0]!.properties[1]!;
    expect(yProp.name.value).toBe('y');
    expect(yProp.value?.kind).toBe('reference');
    expect((yProp.value as ReferenceValueNode).segments).toEqual(['gate']);

    const beta = doc.declarations[1] as BlockDeclaration;
    expect(beta.kind).toBe('entity');
    expect(beta.name?.value).toBe('beta');
    expect(beta.components).toHaveLength(1);
    expect(beta.components[0]!.name.value).toBe('tag');
  });

  test('recovers from bad def lines, unclosed strings, and top-level junk', () => {
    const source = [
      '??? stray junk',
      'def stats {',
      '  hp: int not nul',
      '  mp: int not null default 10',
      '  bad: int y: int',
      '}',
      'entity hero {',
      '  bio { name: "unterminated',
      '}'
    ].join('\n');

    const doc = parseTolerant(source, 'broken-def.edl');
    expect(doc.errors.length).toBeGreaterThan(0);
    expect(doc.declarations[0]!.kind).toBe('error');

    const def = doc.declarations[1] as ComponentDefDeclaration;
    expect(def.kind).toBe('def');
    expect(def.name?.value).toBe('stats');
    expect(def.columns.map(c => c.name.value)).toEqual(['hp', 'mp', 'bad']);
    expect(def.columns[1]!.flags.map(f => f.kind)).toEqual(['not_null']);
    expect(def.columns[1]!.default?.kind).toBe('raw');

    const hero = doc.declarations[2] as BlockDeclaration;
    expect(hero.kind).toBe('entity');
    expect(hero.name?.value).toBe('hero');
    expect(hero.components[0]!.name.value).toBe('bio');
  });

  test('recovers half-typed property without colon or value and bare $ reference', () => {
    const source = [
      'entity draft {',
      '  pos {',
      '    x',
      '    y:',
      '    z: $',
      '  }',
      '}'
    ].join('\n');

    const doc = parseTolerant(source, 'draft.edl');
    expect(doc.errors.length).toBeGreaterThan(0);
    const entity = doc.declarations[0] as BlockDeclaration;
    const props = entity.components[0]!.properties;
    expect(props.map(p => p.name.value)).toEqual(['x', 'y', 'z']);
    expect(props[0]!.colonRange).toBeUndefined();
    expect(props[1]!.colonRange).toBeDefined();
    expect(props[1]!.value).toBeUndefined();
    expect(props[2]!.value?.kind).toBe('reference');
    expect((props[2]!.value as ReferenceValueNode).path).toBe('$');
  });
});
