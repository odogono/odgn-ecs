import { describe, expect, test } from 'bun:test';

import { suite } from '../../__test__/support/corpus';
import { defineComponent, s } from '../../component';
import {
  CATALOGUE_VERSION,
  StoreError,
  closeStore,
  component,
  define,
  exportCatalogue,
  openStore,
  parseCatalogue,
  type ColumnType,
  type Component,
  type OnDelete
} from '../index';

type RawColumn = {
  case_insensitive?: boolean;
  default?: unknown;
  index?: boolean;
  name: string;
  on_delete?: OnDelete;
  optional?: boolean;
  type: ColumnType;
  unique?: boolean;
};

type RawComponent = {
  buildable?: boolean;
  columns: RawColumn[];
  name: string;
  play_state?: boolean;
};

type CatalogueCase =
  | {
      components: RawComponent[];
      expect_json: string;
      kind: 'export';
      name: string;
    }
  | {
      components: RawComponent[];
      expect_error: string;
      kind: 'export_error';
      name: string;
    }
  | {
      expect_components: RawComponent[];
      expect_json?: string;
      expect_version: number;
      input: string;
      kind: 'parse';
      name: string;
    }
  | {
      expect_error: string;
      input: string;
      kind: 'parse_error';
      name: string;
    };

type CatalogueSuite = { cases: CatalogueCase[] };

const buildComponent = (raw: RawComponent): Component =>
  component(
    raw.name,
    raw.columns.map(c => ({
      ...(c.case_insensitive !== undefined
        ? { caseInsensitive: c.case_insensitive }
        : {}),
      ...(c.default !== undefined ? { default: c.default } : {}),
      ...(c.index !== undefined ? { index: c.index } : {}),
      name: c.name,
      ...(c.on_delete !== undefined ? { onDelete: c.on_delete } : {}),
      ...(c.optional !== undefined ? { optional: c.optional } : {}),
      type: c.type,
      ...(c.unique !== undefined ? { unique: c.unique } : {})
    })),
    raw.play_state ?? false,
    raw.buildable ?? false
  );

const expectStoreError = (fn: () => unknown, code: string) => {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(StoreError);
    expect((error as StoreError).code).toBe(code);
    return;
  }
  throw new Error(`Expected StoreError('${code}'), but succeeded`);
};

describe('catalogue corpus', () => {
  for (const [file, spec] of suite<CatalogueSuite>('catalogue')) {
    describe(`catalogue/${file}`, () => {
      for (const c of spec.cases) {
        test(c.name, () => {
          switch (c.kind) {
            case 'export': {
              const defs = c.components.map(buildComponent);
              const json = exportCatalogue(defs);
              expect(json).toBe(c.expect_json);
              const reparsed = parseCatalogue(json);
              expect(reparsed.version).toBe(CATALOGUE_VERSION);
              expect(exportCatalogue(reparsed.components)).toBe(c.expect_json);
              break;
            }
            case 'export_error': {
              const defs = c.components.map(buildComponent);
              expectStoreError(() => exportCatalogue(defs), c.expect_error);
              break;
            }
            case 'parse': {
              const parsed = parseCatalogue(c.input);
              expect(parsed.version).toBe(c.expect_version);
              expect(parsed.components).toEqual(
                c.expect_components.map(buildComponent)
              );
              if (c.expect_json !== undefined) {
                expect(exportCatalogue(parsed.components)).toBe(c.expect_json);
              }
              break;
            }
            case 'parse_error': {
              expectStoreError(() => parseCatalogue(c.input), c.expect_error);
              break;
            }
          }
        });
      }
    });
  }
});

describe('TypeScript catalogue helpers', () => {
  test('exportCatalogue accepts CDef from defineComponent and matches Component bytes', () => {
    const Stats = defineComponent({
      buildable: false,
      id: 'stats',
      playState: true,
      schema: {
        hp: s.int().default(10).indexed(),
        name: s.string().optional().unique().caseInsensitive().default('hero'),
        speed: s.float().default(2)
      }
    });
    const Holder = defineComponent({
      id: 'holder',
      schema: {
        owner: s.entityId().required().onDelete('cascade'),
        room: s.entityId().onDelete('nullify')
      }
    });
    const Tag = defineComponent({
      buildable: true,
      id: 'empty_tag',
      schema: {}
    });

    const fromCDefs = exportCatalogue([Stats, Tag, Holder]);
    const fromComponents = exportCatalogue([
      component('empty_tag', [], false, true),
      component('holder', [
        { name: 'owner', onDelete: 'cascade', optional: false, type: 'eid' },
        { name: 'room', onDelete: 'nullify', optional: true, type: 'eid' }
      ]),
      component(
        'stats',
        [
          {
            default: 10,
            index: true,
            name: 'hp',
            optional: false,
            type: 'int'
          },
          {
            caseInsensitive: true,
            default: 'hero',
            name: 'name',
            optional: true,
            type: 'string',
            unique: true
          },
          { default: 2, name: 'speed', optional: false, type: 'float' }
        ],
        true,
        false
      )
    ]);

    expect(fromCDefs).toBe(fromComponents);

    // Parsed catalogue components can be defined directly into a fresh Store.
    const parsed = parseCatalogue(fromCDefs);
    const store = openStore();
    try {
      for (const comp of parsed.components) {
        define(store, comp);
      }
      expect(exportCatalogue(store.components.values())).toBe(fromCDefs);
    } finally {
      closeStore(store);
    }
  });

  test('exportCatalogue rejects lone UTF-16 surrogates and circular defaults as invalid_value', () => {
    expectStoreError(
      () =>
        exportCatalogue([
          component('bad_utf8', [
            { default: '\ud800', name: 'text', type: 'string' }
          ])
        ]),
      'invalid_value'
    );

    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expectStoreError(
      () =>
        exportCatalogue([
          component('bad_cycle', [
            { default: cyclic, name: 'meta', type: 'json' }
          ])
        ]),
      'invalid_value'
    );
  });
});
