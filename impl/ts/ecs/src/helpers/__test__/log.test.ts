import { afterEach, describe, expect, spyOn, test } from 'bun:test';

import { createLog } from '../log';

const spies: { mockRestore: () => void }[] = [];
const spy = (
  method: 'assert' | 'group' | 'info' | 'log' | 'table' | 'warn'
) => {
  const s = spyOn(console, method).mockImplementation(() => {});
  spies.push(s);
  return s;
};

afterEach(() => {
  for (const s of spies.splice(0)) {
    s.mockRestore();
  }
});

describe('createLog', () => {
  test('prefixes a line with the time since the last and its name', () => {
    const log = spy('log');
    createLog('world').log('ready', 3);

    const [prefix, ...rest] = log.mock.calls[0]!;
    expect(prefix).toMatch(/^\[\d+]\[world]$/);
    expect(rest).toEqual(['ready', 3]);
  });

  test('leaves out the name when it has none', () => {
    const info = spy('info');
    createLog().info('x');

    expect(info.mock.calls[0]![0]).toMatch(/^\[\d+]$/);
  });

  test('says nothing for a type it was told to leave out', () => {
    const warn = spy('warn');
    const log = spy('log');
    const logger = createLog('world', ['warn']);
    logger.warn('hidden');
    logger.log('shown');

    expect(warn).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledTimes(1);
    expect(logger._isDisabled).toEqual(['warn']);
    expect(logger._prefix).toBe('world');
  });

  test('asserts with the prefix joined into the message', () => {
    const assert = spy('assert');
    createLog('world').assert(false, 'bad', 'thing');

    const [condition, message] = assert.mock.calls[0]!;
    expect(condition).toBe(false);
    expect(message).toMatch(/^\[\d+]\[world] bad thing$/);
  });

  test('passes groups and tables through without a prefix', () => {
    const group = spy('group');
    const table = spy('table');
    const logger = createLog('world');
    logger.group('heading');
    logger.table([{ a: 1 }]);

    expect(group.mock.calls[0]).toEqual(['heading']);
    expect(table.mock.calls[0]).toEqual([[{ a: 1 }]]);
  });
});
