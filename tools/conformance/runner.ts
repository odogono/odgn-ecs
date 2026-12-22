// Orchestrates fast-check generation, shrinking, worker execution, comparison
// and coverage enforcement (docs/plans/conformance.md).
import fc from 'fast-check';

import type { StoreTrace } from '../../impl/ts/ecs/src/__test__/support/conformance-runner';
import {
  compareOutcomes,
  formatMismatchReport,
  type Mismatch,
  type ReferenceTrace
} from './compare';
import {
  GENERATED_OPS,
  TARGETED_ERRORS,
  abstractCaseArb,
  renderCase,
  type AbstractCase
} from './generator';
import type { ConformanceCase, WorkerOutcome } from './protocol';

export type BackendExecutor = {
  name: string;
  run: (testCase: ConformanceCase) => Promise<WorkerOutcome>;
};

export type ConformanceOptions = {
  baselineBackend?: string;
  checkCoverage?: boolean;
  executors: BackendExecutor[];
  maxDurationMs?: number;
  maxOps?: number;
  numRuns: number;
  replayFlags?: string[];
  seed: number;
};

export type ConformanceSummary = {
  casesRun: number;
  elapsedMs: number;
  errorCounts: Record<string, number>;
  mismatch?: {
    baselineTrace?: StoreTrace;
    mismatch: Mismatch;
    reference?: ReferenceTrace;
    report: string;
    shrunkAbstract: AbstractCase;
    shrunkCase: ConformanceCase;
  };
  missingErrors: string[];
  missingOps: string[];
  ok: boolean;
  opCounts: Record<string, number>;
  seed: number;
};

export const runConformance = async (
  options: ConformanceOptions
): Promise<ConformanceSummary> => {
  const {
    baselineBackend = options.executors[0]!.name,
    checkCoverage = true,
    executors,
    maxDurationMs,
    maxOps = 30,
    numRuns,
    replayFlags = [],
    seed
  } = options;

  const opCounts: Record<string, number> = Object.fromEntries(
    GENERATED_OPS.map(op => [op, 0])
  );
  const errorCounts: Record<string, number> = Object.fromEntries(
    TARGETED_ERRORS.map(err => [err, 0])
  );

  const startedAt = Date.now();
  let casesRun = 0;

  let lastMismatch:
    | {
        baselineTrace?: StoreTrace;
        mismatch: Mismatch;
        reference?: ReferenceTrace;
        shrunkAbstract: AbstractCase;
        shrunkCase: ConformanceCase;
      }
    | undefined;

  const pickReference = (
    outcomes: Map<string, WorkerOutcome>
  ): ReferenceTrace | undefined => {
    const base = outcomes.get(baselineBackend);
    if (base?.ok) {
      return { backend: baselineBackend, trace: base.trace };
    }
    for (const [name, outcome] of outcomes) {
      if (outcome.ok) {
        return { backend: name, trace: outcome.trace };
      }
    }
    return undefined;
  };

  const evaluate = async (abstractCase: AbstractCase) => {
    const testCase = renderCase(abstractCase);
    const results = await Promise.all(
      executors.map(
        async exec => [exec.name, await exec.run(testCase)] as const
      )
    );
    const outcomes = new Map<string, WorkerOutcome>(results);
    const mismatch = compareOutcomes(testCase, baselineBackend, outcomes);
    const baseOutcome = outcomes.get(baselineBackend);
    const baselineTrace = baseOutcome?.ok ? baseOutcome.trace : undefined;
    const reference = pickReference(outcomes);
    return { baselineTrace, mismatch, reference, testCase };
  };

  const result = await fc.check(
    fc.asyncProperty(abstractCaseArb(maxOps), async abstractCase => {
      casesRun++;
      for (const op of abstractCase.ops) {
        opCounts[op.kind] = (opCounts[op.kind] ?? 0) + 1;
      }

      const { baselineTrace, mismatch, reference, testCase } =
        await evaluate(abstractCase);
      if (baselineTrace) {
        for (const entry of baselineTrace.entries) {
          if (entry.status === 'error') {
            errorCounts[entry.error] = (errorCounts[entry.error] ?? 0) + 1;
          }
        }
      }

      if (mismatch) {
        lastMismatch = {
          baselineTrace,
          mismatch,
          reference,
          shrunkAbstract: abstractCase,
          shrunkCase: testCase
        };
        return false;
      }
      return true;
    }),
    {
      endOnFailure: false,
      ...(maxDurationMs !== undefined
        ? {
            interruptAfterTimeLimit: maxDurationMs,
            markInterruptAsFailure: false
          }
        : {}),
      numRuns,
      seed
    }
  );

  const elapsedMs = Date.now() - startedAt;

  if (result.failed && result.counterexample) {
    const shrunkAbstract = result.counterexample[0];
    // Re-evaluate the final shrunk counterexample so the report shows the
    // exact mismatch and trace for the minimal sequence.
    const { baselineTrace, mismatch, reference, testCase } =
      await evaluate(shrunkAbstract);
    const finalMismatch = mismatch ?? lastMismatch!.mismatch;
    const finalCase = mismatch ? testCase : lastMismatch!.shrunkCase;
    const finalTrace = mismatch ? baselineTrace : lastMismatch?.baselineTrace;
    const finalReference = mismatch ? reference : lastMismatch?.reference;
    const replayRuns =
      maxDurationMs !== undefined ? Math.max(1, result.numRuns) : numRuns;
    const replayHint = [
      'bun',
      'tools/conformance/run.ts',
      '--seed',
      String(seed),
      '--runs',
      String(replayRuns),
      ...replayFlags
    ].join(' ');
    const report = formatMismatchReport(
      seed,
      finalMismatch,
      finalCase,
      finalReference,
      replayHint
    );
    return {
      casesRun,
      elapsedMs,
      errorCounts,
      mismatch: {
        baselineTrace: finalTrace,
        mismatch: finalMismatch,
        reference: finalReference,
        report,
        shrunkAbstract,
        shrunkCase: finalCase
      },
      missingErrors: [],
      missingOps: [],
      ok: false,
      opCounts,
      seed
    };
  }

  const missingOps = checkCoverage
    ? GENERATED_OPS.filter(op => (opCounts[op] ?? 0) === 0)
    : [];
  const missingErrors = checkCoverage
    ? TARGETED_ERRORS.filter(err => (errorCounts[err] ?? 0) === 0)
    : [];

  return {
    casesRun,
    elapsedMs,
    errorCounts,
    missingErrors,
    missingOps,
    ok: missingOps.length === 0 && missingErrors.length === 0,
    opCounts,
    seed
  };
};
