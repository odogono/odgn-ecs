import {
  begin,
  commit,
  discardChanges,
  dueSystems,
  nextDue,
  rollback,
  takeChanges,
  type ChangeSetEntry,
  type Eid,
  type Store,
  type System
} from '../store';
import { checkJsonValue } from '../store/json';
import { runScheduledSystem } from '../store/system';
import {
  EPOCH_US,
  MAX_TIMER_AT,
  MAX_WORLD_TIME,
  MIN_TIMER_AT,
  checkWorldTime,
  isTimerAt,
  isWorldTime
} from '../store/time';
import type { EngineAdapter, EngineOutcome, EnginePending } from './adapter';
import {
  checkIdempotencyKey,
  deleteWaiting,
  ensureTables,
  getReceipt,
  insertWaiting,
  putReceipt,
  putWorldTime,
  storedWorldTime,
  type StepReceipt
} from './tables';
import {
  dueTimers,
  fireTimer,
  nextTimerAt,
  timerExists,
  type Timer
} from './timers';

export {
  EPOCH_US,
  MAX_TIMER_AT,
  MAX_WORLD_TIME,
  MIN_TIMER_AT,
  isTimerAt,
  isWorldTime
};

/** World time `ms` as microseconds since the Unix epoch, as timers keep it */
export const instantUs = (ms: number) => EPOCH_US + ms * 1000;

/** World time `ms` as NorthTalk's Clock reads it */
const clock = (ms: number) => BigInt(instantUs(ms));

/**
 * The first whole World millisecond at or after a NorthTalk instant, so a
 * fractional deadline wakes when its Run can resume rather than just before
 */
const ceilWorldMs = (us: bigint) => {
  const delta = us - BigInt(EPOCH_US);
  const ms = delta / 1000n;
  return Number(delta % 1000n > 0n ? ms + 1n : ms);
};

/**
 * One message handed to an entity's Message Path, or to a Service Script,
 * from outside Scripts, as `OdgnEcsEngine.Delivery`. `asks` is `deliver`
 * (the default), `request` or `decide`; a Service Script can only be asked.
 * `host` is a term the Delivery's Capability calls see.
 */
export type Delivery<V = unknown> = {
  args?: readonly V[];
  asks?: 'decide' | 'deliver' | 'request';
  host?: unknown;
  message: string;
  to: Eid | { service: string };
};

/** What a restart reports abandoned, for an input left waiting */
export type Waiting = { actor?: Eid; input: string };

type Continuation<V> = (step: Step<V>, outcome: EngineOutcome<V>) => unknown;

type WaitingEntry<V> = {
  actor?: Eid;
  input: string;
  pending: EnginePending<V>;
  row: number | undefined;
  then: Continuation<V>;
};

/**
 * The handle a Host's input gets while its Step runs, as
 * `OdgnEcsEngine.Step`. It is good only for the Step it was given in.
 */
export type Step<V = unknown> = {
  /** Asks a Request or Decision; see `Engine` */
  ask: (
    delivery: Delivery<V>,
    waiting: Waiting,
    then: Continuation<V>
  ) => Promise<unknown>;
  /** Sends a Delivery in this Step */
  deliver: (delivery: Delivery<V>) => EnginePending<V> | string;
  /** The Step's World time, in milliseconds */
  now: number;
  /** Pumps until the Group is idle */
  pump: () => void;
  store: Store;
  talk: EngineAdapter<V> | undefined;
};

/** What `step` gives the hook after a commit */
export type StepOutput<R = unknown> = {
  changes: ChangeSetEntry[];
  output: unknown;
  result: R;
  world_time: number;
};

export type StepResult<R = unknown> =
  | {
      deduplicated?: boolean;
      ok: true;
      output: StepOutput<R>;
      receipt?: StepReceipt;
    }
  | { error: unknown; ok: false };

export type StepOptions<R = unknown> = {
  /** Move World time to this many milliseconds (integer 0..8,060,514,454,740) before running the Step */
  at?: number;
  /** Optional World-scoped Idempotency key for deduplicating retried Steps */
  idempotencyKey?: string;
  /**
   * Optional JSON-compatible Host result persisted in the Step receipt.
   * May be a value or a function of the Step's return value.
   */
  receiptResult?:
    | ((result: R) => unknown)
    | boolean
    | null
    | number
    | readonly unknown[]
    | Record<string, unknown>
    | string;
};

export type Input<R = unknown, V = unknown> =
  readonly Delivery<V>[] | ((step: Step<V>) => Promise<R> | R);

export type EngineOptions<V = unknown> = {
  /** Called after each Pump; returns whether it sent more work */
  between?: () => boolean;
  /** Called with each Step's result, after its commit or rollback */
  onStep?: (result: StepResult) => void;
  /** Called inside the Step's transaction just before its commit */
  output?: () => unknown;
  /** The Systems to run; each runs with the Step handle as its context */
  systems?: readonly System<Step<V>>[];
  /**
   * The Host's own timers, by the script name it stored them under; each
   * due one is given to its handler instead of being delivered, and is the
   * Host's to remove
   */
  timers?: Readonly<Record<string, (step: Step<V>, timer: Timer) => unknown>>;
  /** World time to start at, in milliseconds (integer 0..8,060,514,454,740); by default the World's */
  worldTime?: number;
};

const runInput = async <R, V>(step: Step<V>, input: Input<R, V>) => {
  if (typeof input === 'function') {
    return await input(step);
  }
  for (const d of input) {
    step.deliver(d);
  }
  return undefined as R;
};

/**
 * Runs Steps, Systems and timers and tracks World time (ADR 0003).
 * An optional EngineAdapter handles Script Deliveries and Waiting inputs.
 * The Host supplies World time and calls the engine from the one place
 * that writes the World (Hero World ADR 0011).
 *
 * - `step` runs one input as one Step: begin, the input, Pumps until the
 *   Group is idle, the Waiting inputs it settles, then one `COMMIT`. If the
 *   input throws or a listed Delivery can't be sent, the whole Step rolls
 *   back, Script work admitted during that Step is discarded when the adapter
 *   implements `rollbackStep`, and inputs already waiting carry on. If
 *   rollback cleanup fails, the engine marks itself stopped.
 * - `advance` moves World time on and runs, each as its own Step: the due
 *   timers, earliest first; one Step for the adapter if its deadline has
 *   come or it needs a Pump after commit or rollback; then the due Systems,
 *   in the order given.
 * - `nextDeadline` says when `advance` next has work.
 * - The `onStep` hook gets each Step's result.
 *
 * Deliveries require an adapter. Await each Step before starting another.
 */
export const createEngine = <V = unknown>(
  store: Store,
  talk?: EngineAdapter<V>,
  options: EngineOptions<V> = {}
) => {
  let worldTime =
    options.worldTime === undefined
      ? checkWorldTime(storedWorldTime(store))
      : checkWorldTime(options.worldTime);
  ensureTables(store);
  const systems = options.systems ?? [];
  const handlers = options.timers ?? {};
  const between = options.between ?? (() => false);
  /** The adapter's next deadline, in World time */
  let deadline: number | undefined;
  const waiting = new Map<number, WaitingEntry<V>>();
  let nextKey = 0;
  let stopped: { reason: unknown } | undefined;

  const ensureRunning = () => {
    if (stopped || store.transactions.recoveryRequired) {
      throw new Error(
        'Engine has stopped and must be restarted from committed World state',
        { cause: stopped?.reason }
      );
    }
  };

  const adapter = () => {
    if (!talk) {
      throw new Error('Delivery requires an adapter');
    }
    return talk;
  };

  const deliver = (now: number, d: Delivery<V>): EnginePending<V> | string => {
    const target = adapter();
    const args = d.args ?? [];
    const send = { host: d.host };
    const asks = d.asks ?? 'deliver';
    if (typeof d.to === 'object') {
      const { service } = d.to;
      switch (asks) {
        case 'request':
          return target.requestService(
            service,
            d.message,
            args,
            clock(now),
            send
          );
        case 'decide':
          return target.decideService(service, d.message, args, send);
        default:
          throw new Error(`A Service Script can only be asked: ${service}`);
      }
    }
    switch (asks) {
      case 'request':
        return target.request(d.to, d.message, args, clock(now), send);
      case 'decide':
        return target.decide(d.to, d.message, args, send);
      default:
        return target.deliver(d.to, d.message, args, send);
    }
  };

  const setDeadline = (next: bigint | undefined) => {
    deadline = next === undefined ? undefined : ceilWorldMs(next);
  };

  const pump = (now: number) => {
    setDeadline(talk?.pumpUntilIdle(clock(now), { between }));
  };

  const handle = (now: number): Step<V> => {
    const step: Step<V> = {
      ask: async (d, wait, then) => {
        const pending = deliver(now, d) as EnginePending<V>;
        pump(now);
        const result = await adapter().outcome(pending);
        if (result.kind === 'waiting') {
          waiting.set(nextKey++, {
            actor: wait.actor,
            input: wait.input,
            pending,
            row: undefined,
            then
          });
          return 'waiting';
        }
        return then(step, result);
      },
      deliver: d => deliver(now, d),
      now,
      pump: () => pump(now),
      store,
      talk
    };
    return step;
  };

  // Every input still waiting whose Run has now ended gets its outcome, in
  // this Step; any still waiting keeps or gains its row. Inputs that start
  // waiting in a continuation are seen by the next Step.
  const settleWaiting = async (
    step: Step<V>,
    onConsumedCommitted: () => void
  ) => {
    // a snapshot: inputs that start waiting in a continuation wait for the
    // next Step
    for (const [key, w] of new Map(waiting)) {
      const result = await adapter().outcome(w.pending);
      if (result.kind === 'waiting') {
        w.row ??= insertWaiting(store, w.actor, w.input);
      } else {
        if (w.row !== undefined) {
          onConsumedCommitted();
          deleteWaiting(store, w.row);
        }
        waiting.delete(key);
        await w.then(step, result);
      }
    }
    // Persist any Waiting inputs added by continuations before commit
    for (const w of waiting.values()) {
      w.row ??= insertWaiting(store, w.actor, w.input);
    }
  };

  // After a recoverable rollback the inputs waiting before the Step carry on,
  // and any that started waiting in it are dropped with its work.
  const restoreWaiting = (before: Map<number, WaitingEntry<V>>) => {
    for (const [key, w] of waiting) {
      if (!before.has(key)) {
        adapter().abandon(w.pending);
        waiting.delete(key);
      }
    }
    for (const [key, w] of before) {
      if (waiting.has(key)) {
        waiting.set(key, w);
      }
    }
  };

  /**
   * Runs `input` as one Step. Option `at` moves World time to that many
   * milliseconds first, without running what is due. Option `idempotencyKey`
   * deduplicates retries against committed Step receipts in this World.
   */
  const step = <R = unknown>(
    input: Input<R, V>,
    stepOptions: StepOptions<R> = {}
  ): Promise<StepResult<R>> =>
    store.transactions.duringAsyncExecution(() =>
      runStep(h => runInput(h, input), stepOptions)
    );

  const runStep = async <R>(
    execute: (h: Step<V>) => Promise<R>,
    stepOptions: StepOptions<R>
  ): Promise<StepResult<R>> => {
    ensureRunning();
    const nextAt =
      stepOptions.at === undefined ? undefined : checkWorldTime(stepOptions.at);
    const hasKey = stepOptions.idempotencyKey !== undefined;
    let idempotencyKey: string | undefined;
    if (hasKey) {
      try {
        idempotencyKey = checkIdempotencyKey(stepOptions.idempotencyKey);
      } catch (error) {
        const failed: StepResult<R> = { error, ok: false };
        options.onStep?.(failed);
        return failed;
      }
    }

    begin(store);
    if (idempotencyKey !== undefined) {
      let existing: StepReceipt | undefined;
      try {
        existing = getReceipt(store, idempotencyKey);
      } catch (error) {
        rollback(store);
        discardChanges(store);
        const failed: StepResult<R> = { error, ok: false };
        options.onStep?.(failed);
        return failed;
      }
      if (existing) {
        rollback(store);
        return {
          deduplicated: true,
          ok: true,
          output: {
            changes: [],
            output: undefined,
            result: (existing.hasResult ? existing.result : undefined) as R,
            world_time: existing.worldTime
          },
          receipt: existing
        };
      }
    }

    if (nextAt !== undefined) {
      worldTime = nextAt;
    }
    const now = worldTime;
    store.transactions.recordContext('step', now);
    const before = new Map(
      [...waiting].map(([key, w]) => [key, { ...w }] as const)
    );
    const beforeDeadline = deadline;
    const h = handle(now);

    let value: R;
    let output: unknown;
    let receipt: StepReceipt | undefined;
    let consumedCommittedWaiting = false;
    let stepOpen = false;
    try {
      // Changes made since the last Step, outside one, are not this Step's
      discardChanges(store);
      putWorldTime(store, now);
      talk?.beginStep?.();
      stepOpen = true;
      value = await execute(h);
      pump(now);
      await settleWaiting(h, () => {
        consumedCommittedWaiting = true;
      });
      putWorldTime(store, now);
      output = options.output?.();
      if (idempotencyKey !== undefined) {
        if (stepOptions.receiptResult === undefined) {
          receipt = {
            hasResult: false,
            key: idempotencyKey,
            worldTime: now
          };
        } else {
          const raw =
            typeof stepOptions.receiptResult === 'function'
              ? (stepOptions.receiptResult as (r: R) => unknown)(value)
              : stepOptions.receiptResult;
          checkJsonValue(raw);
          const encoded = JSON.stringify(raw);
          receipt = {
            hasResult: true,
            key: idempotencyKey,
            result: JSON.parse(encoded),
            worldTime: now
          };
        }
        putReceipt(store, receipt);
      }
    } catch (error) {
      if (consumedCommittedWaiting) {
        // The adapter already released the reply to a previously committed
        // Waiting input and cannot rewind it (ADR 0006). Mark stopped before
        // cleanup so a rollback/discard failure cannot leave the engine running.
        stopped = { reason: error };
      }
      rollback(store);
      discardChanges(store);
      if (consumedCommittedWaiting) {
        throw error;
      }
      if (stepOpen && talk?.rollbackStep) {
        try {
          const rolledBack = talk.rollbackStep();
          if (rolledBack) {
            setDeadline(rolledBack.nextDeadline);
          } else {
            deadline = beforeDeadline;
          }
        } catch (cleanupError) {
          stopped = { reason: cleanupError };
          throw cleanupError;
        }
      }
      restoreWaiting(before);
      const failed: StepResult<R> = { error, ok: false };
      options.onStep?.(failed);
      return failed;
    }

    try {
      commit(store);
    } catch (error) {
      // Unrecoverable commit failure: do not assume rollback or publish success
      // (ADR 0006). Stop the engine and propagate to the Host.
      stopped = { reason: error };
      throw error;
    }

    talk?.commitStep?.();

    // Post-commit: any failure here propagates with the commit preserved
    const result: StepResult<R> = {
      ...(receipt ? { deduplicated: false, receipt } : {}),
      ok: true,
      output: {
        changes: takeChanges(store),
        output,
        result: value,
        world_time: now
      }
    };
    options.onStep?.(result);
    return result;
  };

  const fire = (s: Step<V>, timer: Timer) => {
    const handler = handlers[timer.script];
    return handler ? handler(s, timer) : fireTimer(adapter(), store, timer);
  };

  /**
   * Moves World time to `ms` (integer `0..8,060,514,454,740`) and runs what is
   * due, each as its own Step. World time is kept even when nothing is due.
   * Throws `TypeError` for an out-of-range or non-integer time before writing.
   */
  const advance = async (ms: number) => {
    ensureRunning();
    putWorldTime(store, ms);
    const nextMs = ms === 0 ? 0 : ms;
    worldTime = nextMs;
    for (const timer of dueTimers(store, instantUs(nextMs))) {
      // Skip any timer cancelled, replaced or owner-deleted by an earlier Step
      // in this advance, even if its rowid would otherwise have been reused
      if (!timerExists(store, timer.id)) {
        continue;
      }
      await step(s => fire(s, timer));
    }
    if (talk?.needsPump?.() || (deadline !== undefined && deadline <= nextMs)) {
      await step(() => undefined);
    }
    for (const system of dueSystems(store, systems, nextMs)) {
      await store.transactions.duringAsyncExecution(() =>
        runStep(s => runScheduledSystem(store, system, s.now, s), {})
      );
    }
  };

  /**
   * The earliest World time, in milliseconds, at which `advance` has work:
   * a timer, the adapter's deadline or a System. Undefined when nothing waits
   * on time.
   */
  const nextDeadline = (): number | undefined => {
    const at = nextTimerAt(store);
    const times = [
      at === undefined ? undefined : ceilWorldMs(BigInt(at)),
      talk?.needsPump?.() ? worldTime : deadline,
      nextDue(store, systems)
    ].filter(t => t !== undefined);
    return times.length === 0 ? undefined : Math.min(...times);
  };

  return {
    advance,
    /** Whether the engine has stopped after an unrecoverable failure (ADR 0006) */
    get isStopped() {
      return stopped !== undefined || store.transactions.recoveryRequired;
    },
    nextDeadline,
    step,
    store,
    talk,
    /** World time, in milliseconds, as the Host last gave it */
    get worldTime() {
      return worldTime;
    }
  };
};

export type Engine<V = unknown> = ReturnType<typeof createEngine<V>>;
