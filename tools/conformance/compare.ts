// Trace comparison and runnable shrunk corpus case formatting
// (docs/plans/conformance.md).
import type {
  StoreTrace,
  TraceEntry
} from '../../impl/ts/ecs/src/__test__/support/conformance-runner';
import type { ConformanceCase, WorkerOutcome } from './protocol';

export type TraceDiff =
  | {
      actual: unknown;
      baseline: unknown;
      field: string;
      kind: 'committed';
    }
  | {
      actual: TraceEntry;
      baseline: TraceEntry;
      index: number;
      kind: 'entry';
      op: unknown[];
    }
  | {
      actualCrash?: string;
      baselineCrash?: string;
      kind: 'crash';
    };

export type Mismatch = {
  agreeWithBaseline: string[];
  agreeWithOther: string[];
  baselineBackend: string;
  diff: TraceDiff;
  otherBackend: string;
};

/**
 * Deep structural equality matching docs/plans/conformance.md:
 * - Objects compare without regard to key order.
 * - Numbers compare by numeric value (so 2 equals 2.0 per S3).
 */
export const valuesEqual = (a: unknown, b: unknown): boolean => {
  if (a === b) {
    return true;
  }
  if (typeof a === 'number' && typeof b === 'number') {
    return a === b;
  }
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) {
      return false;
    }
    for (let i = 0; i < a.length; i++) {
      if (!valuesEqual(a[i], b[i])) {
        return false;
      }
    }
    return true;
  }
  if (
    a !== null &&
    b !== null &&
    typeof a === 'object' &&
    typeof b === 'object' &&
    !Array.isArray(a) &&
    !Array.isArray(b)
  ) {
    const ao = a as Record<string, unknown>;
    const bo = b as Record<string, unknown>;
    const ak = Object.keys(ao);
    const bk = Object.keys(bo);
    if (ak.length !== bk.length) {
      return false;
    }
    for (const k of ak) {
      if (!Object.hasOwn(bo, k) || !valuesEqual(ao[k], bo[k])) {
        return false;
      }
    }
    return true;
  }
  return false;
};

const COMMITTED_FIELDS = [
  'in_transaction',
  'definitions',
  'entities',
  'changes',
  'host_collections',
  'host_items'
] as const;

export const diffTraces = (
  testCase: ConformanceCase,
  baseline: StoreTrace,
  actual: StoreTrace
): TraceDiff | null => {
  const len = Math.max(baseline.entries.length, actual.entries.length);
  for (let i = 0; i < len; i++) {
    const b = baseline.entries[i]!;
    const a = actual.entries[i]!;
    if (!valuesEqual(b, a)) {
      return {
        actual: a,
        baseline: b,
        index: i,
        kind: 'entry',
        op: testCase.ops[i] ?? []
      };
    }
  }
  for (const field of COMMITTED_FIELDS) {
    if (!valuesEqual(baseline.committed[field], actual.committed[field])) {
      return {
        actual: actual.committed[field],
        baseline: baseline.committed[field],
        field,
        kind: 'committed'
      };
    }
  }
  return null;
};

const outcomesEqual = (
  testCase: ConformanceCase,
  a: WorkerOutcome,
  b: WorkerOutcome
): boolean => {
  if (!a.ok || !b.ok) {
    return !a.ok && !b.ok && a.crash === b.crash;
  }
  return diffTraces(testCase, a.trace, b.trace) === null;
};

/**
 * Compares every backend's outcome against `baselineBackend` (ts-memory).
 * Returns the first mismatch found, along with which other backends agree with
 * each side. Every mismatch fails (no open register entry needs an excuse).
 */
export const compareOutcomes = (
  testCase: ConformanceCase,
  baselineBackend: string,
  outcomes: Map<string, WorkerOutcome>
): Mismatch | null => {
  const base = outcomes.get(baselineBackend);
  if (!base) {
    throw new Error(`Missing baseline outcome for ${baselineBackend}`);
  }
  const names = [...outcomes.keys()];

  if (!base.ok) {
    const other = names.find(n => n !== baselineBackend) ?? baselineBackend;
    return {
      agreeWithBaseline: [baselineBackend],
      agreeWithOther: names.filter(
        n => n !== baselineBackend && outcomes.get(n)!.ok
      ),
      baselineBackend,
      diff: { baselineCrash: base.crash, kind: 'crash' },
      otherBackend: other
    };
  }

  for (const name of names) {
    if (name === baselineBackend) {
      continue;
    }
    const other = outcomes.get(name)!;
    let diff: TraceDiff | null;
    if (!other.ok) {
      diff = { actualCrash: other.crash, kind: 'crash' };
    } else {
      diff = diffTraces(testCase, base.trace, other.trace);
    }
    if (diff) {
      const agreeWithBaseline = names.filter(n =>
        outcomesEqual(testCase, outcomes.get(n)!, base)
      );
      const agreeWithOther = names.filter(n =>
        outcomesEqual(testCase, outcomes.get(n)!, other)
      );
      return {
        agreeWithBaseline,
        agreeWithOther,
        baselineBackend,
        diff,
        otherBackend: name
      };
    }
  }
  return null;
};

export type ReferenceTrace = {
  backend: string;
  trace: StoreTrace;
};

/**
 * Renders a shrunk failing case into the exact Store-op corpus JSON shape
 * runnable by `corpus/` runners, with expectations taken from `reference`
 * (normally `ts-memory`, falling back to the first non-crashing backend if
 * `ts-memory` crashed) and explicitly marked UNCONFIRMED.
 *
 * Per `spec/store.md#errors`, backend-specific errors (normalised to `other`)
 * are never asserted in `corpus/`, so an `other` entry is emitted as a bare op
 * rather than `["fails", "other", op]`.
 */
export const toRunnableCorpusCase = (
  testCase: ConformanceCase,
  reference?: ReferenceTrace
): { corpus: Record<string, unknown>; hasOtherError: boolean } => {
  if (!reference) {
    return {
      corpus: {
        cases: [
          {
            name: 'UNCONFIRMED shrunk mismatch (all backends crashed)',
            ops: testCase.ops
          }
        ],
        components: testCase.components ?? [],
        entities: testCase.entities ?? []
      },
      hasOtherError: false
    };
  }

  const { backend, trace } = reference;
  const idToLabel = new Map<number, string>();
  for (const [label, eid] of Object.entries(trace.ids)) {
    idToLabel.set(eid, label);
  }
  const labelOf = (eid: number) => idToLabel.get(eid) ?? eid;

  let hasOtherError = false;
  const annotatedOps: unknown[][] = [];
  for (let i = 0; i < testCase.ops.length; i++) {
    const op = testCase.ops[i]!;
    const entry = trace.entries[i];
    if (!entry) {
      annotatedOps.push(op);
      continue;
    }
    if (entry.status === 'error') {
      if (entry.error === 'other') {
        hasOtherError = true;
        annotatedOps.push(op);
      } else {
        annotatedOps.push(['fails', entry.error, op]);
      }
      continue;
    }
    const kind = op[0] as string;
    if (kind === 'get') {
      annotatedOps.push(['get', op[1], op[2], entry.value]);
    } else if (kind === 'query') {
      const q = op[1] as Record<string, unknown>;
      if (q.select !== undefined) {
        const rows = (entry.value as [number, unknown][]).map(([id, data]) => [
          labelOf(id),
          data
        ]);
        annotatedOps.push(['query', q, rows]);
      } else {
        const labels = (entry.value as number[]).map(id => labelOf(id));
        annotatedOps.push(['query', q, labels]);
      }
    } else if (kind === 'changes') {
      const rows = (entry.value as [number, string, string, unknown][]).map(
        ([id, comp, k, data]) => [labelOf(id), comp, k, data]
      );
      annotatedOps.push(['changes', rows]);
    } else {
      annotatedOps.push(op);
    }
  }

  const expectChanges = trace.committed.changes.map(([id, comp, k, data]) => [
    labelOf(id),
    comp,
    k,
    data
  ]);

  const otherNote = hasOtherError
    ? '; omits fails assertion for backend-specific "other" error'
    : '';

  return {
    corpus: {
      cases: [
        {
          expect: expectChanges,
          name: `UNCONFIRMED shrunk mismatch (expectations from ${backend}${otherNote}; verify against spec/store.md before adding to corpus/)`,
          ops: annotatedOps
        }
      ],
      components: testCase.components ?? [],
      entities: testCase.entities ?? []
    },
    hasOtherError
  };
};

export const formatMismatchReport = (
  seed: number,
  mismatch: Mismatch,
  shrunkCase: ConformanceCase,
  reference?: ReferenceTrace,
  replayHint?: string
): string => {
  const replay = replayHint ?? `bun tools/conformance/run.ts --seed ${seed}`;
  const lines: string[] = [
    '=== Conformance mismatch ===',
    `Seed: ${seed} (replay with: ${replay})`,
    `Backends: ${mismatch.baselineBackend} vs ${mismatch.otherBackend}`,
    `  Agrees with ${mismatch.baselineBackend}: ${mismatch.agreeWithBaseline.join(', ')}`,
    `  Agrees with ${mismatch.otherBackend}: ${mismatch.agreeWithOther.join(', ')}`
  ];

  if (mismatch.diff.kind === 'entry') {
    lines.push(
      `First difference: entry[${mismatch.diff.index}] op=${JSON.stringify(mismatch.diff.op)}`,
      `  ${mismatch.baselineBackend}: ${JSON.stringify(mismatch.diff.baseline)}`,
      `  ${mismatch.otherBackend}: ${JSON.stringify(mismatch.diff.actual)}`
    );
  } else if (mismatch.diff.kind === 'committed') {
    lines.push(
      `First difference: committed.${mismatch.diff.field}`,
      `  ${mismatch.baselineBackend}: ${JSON.stringify(mismatch.diff.baseline)}`,
      `  ${mismatch.otherBackend}: ${JSON.stringify(mismatch.diff.actual)}`
    );
  } else {
    lines.push(
      'First difference: worker crash',
      ...(mismatch.diff.baselineCrash
        ? [`  ${mismatch.baselineBackend}: ${mismatch.diff.baselineCrash}`]
        : []),
      ...(mismatch.diff.actualCrash
        ? [`  ${mismatch.otherBackend}: ${mismatch.diff.actualCrash}`]
        : [])
    );
  }

  const { corpus, hasOtherError } = toRunnableCorpusCase(shrunkCase, reference);
  const source = reference
    ? `expectations taken from ${reference.backend}`
    : 'all backends crashed';
  lines.push(
    '',
    `Shrunk corpus case (UNCONFIRMED — ${source}; verify against spec/store.md):`
  );
  if (hasOtherError) {
    lines.push(
      'Note: at least one op failed with a backend-specific error ("other") and is emitted as a bare op because corpus/ never asserts backend-specific codes.'
    );
  }
  lines.push(JSON.stringify(corpus, null, 2));

  return lines.join('\n');
};
