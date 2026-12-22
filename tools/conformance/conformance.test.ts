import { expect, test } from 'bun:test';

import type { StoreBackend } from '@odgn/ecs/experimental/store';
import { closeStore, memoryBackend, openStore } from '@odgn/ecs/store';

import { assertStoreCaseTrace } from '../../impl/ts/ecs/src/__test__/support/conformance';
import {
  runStoreCase,
  type StoreOpCase,
  type StoreTrace
} from '../../impl/ts/ecs/src/__test__/support/conformance-runner';
import {
  formatMismatchReport,
  toRunnableCorpusCase,
  valuesEqual
} from './compare';
import type { ConformanceCase, WorkerOutcome } from './protocol';
import { runConformance } from './runner';

/**
 * Wraps TypeScript's memory backend with a deliberate bug: a `deleteEntity`
 * executed inside a savepoint is re-applied right after `rollbackTo`, so
 * rolling back the savepoint fails to restore the deleted Entity.
 */
const buggySavepointDeleteBackend = (): StoreBackend => {
  const inner = memoryBackend();
  const deletedInSavepoint: number[][] = [];

  return {
    ...inner,
    begin: () => {
      inner.begin();
    },
    commit: () => {
      inner.commit();
      deletedInSavepoint.length = 0;
    },
    deleteEntity: eid => {
      inner.deleteEntity(eid);
      if (deletedInSavepoint.length > 0) {
        deletedInSavepoint.at(-1)!.push(eid);
      }
    },
    name: 'buggy-memory',
    release: name => {
      inner.release(name);
      const top = deletedInSavepoint.pop();
      if (top && deletedInSavepoint.length > 0) {
        deletedInSavepoint.at(-1)!.push(...top);
      }
    },
    rollback: () => {
      inner.rollback();
      deletedInSavepoint.length = 0;
    },
    rollbackTo: name => {
      inner.rollbackTo(name);
      const leaked = deletedInSavepoint.pop() ?? [];
      for (const eid of leaked) {
        if (inner.exists(eid)) {
          inner.deleteEntity(eid);
        }
      }
    },
    savepoint: name => {
      inner.savepoint(name);
      deletedInSavepoint.push([]);
    }
  };
};

const runInProcess =
  (open: () => StoreBackend) =>
  async (testCase: ConformanceCase): Promise<WorkerOutcome> => {
    const store = openStore(open());
    try {
      return { ok: true, trace: runStoreCase(store, testCase, testCase) };
    } catch (error) {
      return {
        crash: error instanceof Error ? error.message : String(error),
        ok: false
      };
    } finally {
      closeStore(store);
    }
  };

test('valuesEqual ignores object key order and compares numbers by value (S3)', () => {
  expect(valuesEqual({ a: 2, b: [1, 2.0] }, { b: [1.0, 2], a: 2.0 })).toBe(
    true
  );
  expect(valuesEqual({ a: 2 }, { a: 3 })).toBe(false);
});

test('toRunnableCorpusCase omits fails assertions for backend-specific "other" errors', () => {
  const testCase: ConformanceCase = {
    components: [],
    entities: [{ id: 'e0' }],
    ops: [
      ['delete', 'e0'],
      ['put', 'e0', 'missing', {}]
    ]
  };
  const trace: StoreTrace = {
    committed: {
      changes: [],
      definitions: [],
      entities: [],
      host_collections: {},
      host_items: {},
      in_transaction: false
    },
    entries: [
      { error: 'other', status: 'error' },
      { error: 'unknown_component', status: 'error' }
    ],
    ids: { e0: 1 },
    lifetimes: {}
  };

  const { corpus, hasOtherError } = toRunnableCorpusCase(testCase, {
    backend: 'ts-memory',
    trace
  });
  expect(hasOtherError).toBe(true);
  const ops = (corpus.cases as StoreOpCase[])[0]!.ops;
  expect(ops[0]).toEqual(['delete', 'e0']);
  expect(ops[1]).toEqual([
    'fails',
    'unknown_component',
    ['put', 'e0', 'missing', {}]
  ]);
});

test('formatMismatchReport falls back to a non-crashing backend when baseline crashes and includes --runs in replay hint', async () => {
  const summary = await runConformance({
    baselineBackend: 'ts-memory',
    checkCoverage: false,
    executors: [
      {
        name: 'ts-memory',
        run: async () => ({ crash: 'boom', ok: false })
      },
      { name: 'ts-memory-ok', run: runInProcess(memoryBackend) }
    ],
    numRuns: 5,
    seed: 42
  });

  expect(summary.ok).toBe(false);
  expect(summary.mismatch?.reference?.backend).toBe('ts-memory-ok');
  expect(summary.mismatch?.report).toContain(
    'bun tools/conformance/run.ts --seed 42 --runs 5'
  );
  expect(summary.mismatch?.report).toContain(
    'expectations taken from ts-memory-ok'
  );
  expect(
    formatMismatchReport(
      42,
      summary.mismatch!.mismatch,
      summary.mismatch!.shrunkCase,
      summary.mismatch!.reference,
      'bun tools/conformance/run.ts --seed 42 --runs 5'
    )
  ).toContain('"expect":');
});

test('finds an injected savepoint-delete rollback bug and shrinks it to a small runnable corpus case', async () => {
  const summary = await runConformance({
    baselineBackend: 'ts-memory',
    checkCoverage: false,
    executors: [
      { name: 'ts-memory', run: runInProcess(memoryBackend) },
      { name: 'buggy-memory', run: runInProcess(buggySavepointDeleteBackend) }
    ],
    numRuns: 400,
    seed: 20261222
  });

  expect(summary.ok).toBe(false);
  expect(summary.mismatch).toBeDefined();

  const { baselineTrace, mismatch, reference, report, shrunkCase } =
    summary.mismatch!;
  expect(mismatch.baselineBackend).toBe('ts-memory');
  expect(mismatch.otherBackend).toBe('buggy-memory');

  // Shrinking should narrow the failing sequence down to a handful of ops
  // containing savepoint + delete + rollback_to.
  expect(shrunkCase.ops.length).toBeLessThanOrEqual(6);
  const opKinds = shrunkCase.ops.map(op => op[0]);
  expect(opKinds).toContain('savepoint');
  expect(opKinds).toContain('delete');
  expect(opKinds).toContain('rollback_to');

  // Report names seed, replay flags, backend pair, agreeing backends, first diff and UNCONFIRMED case.
  expect(report).toContain(
    'Seed: 20261222 (replay with: bun tools/conformance/run.ts --seed 20261222 --runs 400)'
  );
  expect(report).toContain('Backends: ts-memory vs buggy-memory');
  expect(report).toContain('UNCONFIRMED');

  // The emitted shrunk corpus case must pass the exact corpus assertion path
  // and reproduce the baseline trace on ts-memory.
  const { corpus } = toRunnableCorpusCase(shrunkCase, reference);
  const corpusFile = corpus as {
    cases: StoreOpCase[];
    components: [];
    entities: { id: string }[];
  };
  expect(corpusFile.cases.length).toBe(1);
  const store = openStore(memoryBackend());
  try {
    const replay = runStoreCase(store, corpusFile, corpusFile.cases[0]!);
    assertStoreCaseTrace(corpusFile.cases[0]!, replay);
    expect(replay).toEqual(baselineTrace!);
  } finally {
    closeStore(store);
  }
});
