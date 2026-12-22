import { expect, test } from 'bun:test';

import { runStoreCase } from '../../__test__/support/conformance-runner';
import { closeStore, memoryBackend, openStore } from '../index';

test('runStoreCase returns per-op trace entries and committed state, rolling back dangling transactions', () => {
  const store = openStore(memoryBackend());
  try {
    const trace = runStoreCase(
      store,
      {
        components: [{ columns: [{ name: 'hp', type: 'int' }], name: 'stats' }],
        entities: [{ components: { stats: { hp: 10 } }, id: 'a' }]
      },
      {
        ops: [
          ['put', 'a', 'stats', { hp: 12 }],
          ['put', 999, 'stats', { hp: 1 }],
          ['query', { where: [['stats', 'missing_col', 1]] }],
          ['begin'],
          ['put', 'a', 'stats', { hp: 99 }],
          ['query', { select: ['stats'], where: [['stats', 'hp', '>', 50]] }]
        ]
      }
    );

    expect(trace.entries).toEqual([
      { status: 'ok', value: null },
      { error: 'unknown_entity', status: 'error' },
      { error: 'argument_error', status: 'error' },
      { status: 'ok', value: null },
      { status: 'ok', value: null },
      { status: 'ok', value: [[1, { stats: { hp: 99 } }]] }
    ]);

    expect(trace.committed).toEqual({
      changes: [[1, 'stats', 'changed', { hp: 12 }]],
      definitions: [
        {
          columns: [
            {
              case_insensitive: false,
              default: null,
              index: false,
              name: 'hp',
              on_delete: 'restrict',
              optional: true,
              type: 'int',
              unique: false
            }
          ],
          name: 'stats'
        }
      ],
      entities: [[1, { stats: { hp: 12 } }]],
      host_collections: {},
      host_items: {},
      in_transaction: true
    });
  } finally {
    closeStore(store);
  }
});

test('runStoreCase rethrows interpreter mistakes instead of classifying them as argument_error', () => {
  const store = openStore(memoryBackend());
  try {
    expect(() =>
      runStoreCase(store, {}, { ops: [['run', 'missing_system', 0]] })
    ).toThrow('Unknown system missing_system');
    expect(() =>
      runStoreCase(store, {}, { ops: [['detach', 'missing_recording']] })
    ).toThrow('Unknown recording missing_recording');
  } finally {
    closeStore(store);
  }
});
