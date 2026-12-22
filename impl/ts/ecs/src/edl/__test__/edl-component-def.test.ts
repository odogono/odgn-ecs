import { describe, expect, it } from 'bun:test';

import { EDLExecutionError, EDLParseError, composeEDL, parseEDL } from '..';
import { createWorld } from '../../world';

// An included file that declares a component
const readDefs = (file: string) => {
  if (file !== '/game/defs.edl') {
    throw new Error('no such file');
  }
  return 'def tide {\n  high: boolean default false\n}';
};

describe('EDL Component Definitions', () => {
  it('should parse multiple component definitions mixed with atoms/entities', () => {
    const edl = `
      # component first
      def user {
        name: string null
        email: email not null is_unique
      }

      atom chest { described { name: "Chest" description: "A simple wooden chest." } }

      entity item: chest {}
    `;

    const parsed = parseEDL(edl);

    expect(parsed[0]).toEqual({
      columns: [
        { name: 'name', type: 'string' },
        { isUnique: true, name: 'email', optional: false, type: 'email' }
      ],
      id: 'user',
      type: 'component'
    });

    expect(parsed[1]).toEqual({
      components: {
        described: { description: 'A simple wooden chest.', name: 'Chest' }
      },
      id: 'chest',
      type: 'atom'
    });

    expect(parsed[2]).toEqual({
      components: {},
      extends: ['chest'],
      id: 'item',
      type: 'entity'
    });
  });

  it('should preserve default strings including quotes and spaces', () => {
    const edl = `
      def sample {
        note: string default "hello world" # inline comment
        flag: string default true
      }
    `;

    const parsed = parseEDL(edl);
    expect(parsed).toEqual([
      {
        columns: [
          { default: '"hello world"', name: 'note', type: 'string' },
          { default: 'true', name: 'flag', type: 'string' }
        ],
        id: 'sample',
        type: 'component'
      }
    ]);
  });

  it('defines the components it declares when a World is built from it, in an include too', async () => {
    const world = await createWorld([]);
    world.executeEDL('include "defs.edl"\nentity sea { tide { high: true } }', {
      path: '/game/main.edl',
      readFile: readDefs
    });
    // the World was made with no components, so its types know none
    const [sea] = world.queryAll({ with: ['tide' as never] }) as unknown as {
      tide?: unknown;
    }[];

    expect(world.defs.has('tide')).toBe(true);
    expect(sea?.tide).toEqual({ high: true });
  });

  it('keeps single-line defs, unquoted defaults, and json flags valid', () => {
    const parsed = parseEDL(`
      def p { x: int }
      def details {
        title: string default hello world # comment
        width: string default 5" wide # comment
        raw: string default "abc
        settings: json null is_unique default {"mode":"auto"}
      }
    `);

    expect(parsed).toEqual([
      {
        columns: [{ name: 'x', type: 'int' }],
        id: 'p',
        type: 'component'
      },
      {
        columns: [
          { default: 'hello world', name: 'title', type: 'string' },
          { default: '5" wide', name: 'width', type: 'string' },
          { default: '"abc', name: 'raw', type: 'string' },
          {
            default: { mode: 'auto' },
            isUnique: true,
            name: 'settings',
            type: 'json'
          }
        ],
        id: 'details',
        type: 'component'
      }
    ]);
  });

  it('rejects unrecognised tokens in def blocks with syntax errors', () => {
    for (const [source, line, column] of [
      ['def p { x: int y: int }', 1, 16],
      ['def p {\n  x: int not nul defualt 3\n}', 2, 14],
      ['def p { x: int default }', 1, 24],
      ['def p { x: int # c }', 1, 21]
    ] as const) {
      let caught: unknown;
      try {
        composeEDL(source);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(EDLParseError);
      expect((caught as EDLParseError).diagnostics).toMatchObject([
        { column, kind: 'syntax', line, source: '<input>' }
      ]);
    }
  });

  it('rejects duplicate def blocks during Composition with a related location', () => {
    let caught: unknown;
    try {
      composeEDL('def p { x: int }\ndef p { x: int }\n');
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(EDLExecutionError);
    expect((caught as EDLExecutionError).diagnostics).toMatchObject([
      {
        column: 5,
        kind: 'duplicate_definition',
        line: 2,
        name: 'p',
        related: [{ column: 5, line: 1, source: '<input>' }],
        source: '<input>'
      }
    ]);
  });
});
