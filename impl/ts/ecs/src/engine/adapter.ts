import type { Eid } from '../store';
import type { Timer } from './timers';

/**
 * How a Request or Decision stands: its Handler `replied` with a value,
 * `passed` (no Handler, or a Decision allowed), was `vetoed` with a reason,
 * `failed` with an error, or is still `waiting`.
 */
export type EngineOutcome<V> =
  | { kind: 'replied'; value: V }
  | { kind: 'passed' }
  | { kind: 'vetoed'; reason: V | undefined }
  | { error: unknown; kind: 'failed' }
  | { kind: 'waiting' };

/** A Request or Decision the adapter sent, for `outcome` and `abandon` */
export type EnginePending<V> = {
  /** The Delivery's id */
  readonly delivery: string;
  /** Settles with its outcome once it is anything but `waiting` */
  readonly settled: Promise<EngineOutcome<V>>;
};

type Send = { host?: unknown };

/** Script operations used by the engine. V is the adapter's Value type. */
export type EngineAdapter<V> = {
  abandon(pending: EnginePending<V>): void;
  /**
   * Optional per-Step lifecycle: called after receipt deduplication and before
   * any application sends in the Step. Paired with `commitStep` and
   * `rollbackStep`.
   */
  beginStep?(): void;
  /**
   * Optional per-Step lifecycle: called once after the Store commit succeeds
   * and before post-commit callbacks. Must only clear in-memory Step tracking
   * and not throw; if a custom implementation throws, the error propagates
   * with the commit preserved like other post-commit hooks.
   */
  commitStep?(): void;
  decide(
    eid: Eid,
    message: string,
    args: readonly V[],
    send: Send
  ): EnginePending<V>;
  decideService(
    service: string,
    message: string,
    args: readonly V[],
    send: Send
  ): EnginePending<V>;
  deliver(eid: Eid, message: string, args: readonly V[], send?: Send): string;
  needsPump?(): boolean;
  outcome(pending: EnginePending<V>): Promise<EngineOutcome<V>>;
  pumpUntilIdle(
    now: bigint,
    options: { between: () => boolean }
  ): bigint | undefined;
  request(
    eid: Eid,
    message: string,
    args: readonly V[],
    now: bigint,
    send: Send
  ): EnginePending<V>;
  requestService(
    service: string,
    message: string,
    args: readonly V[],
    now: bigint,
    send: Send
  ): EnginePending<V>;
  /**
   * Optional per-Step lifecycle: called after Store rollback on a recoverable
   * Step failure to discard Script work admitted during that Step without
   * Pumping user code. Returns `{ nextDeadline }` (epoch microseconds, or
   * `undefined`) when Script work was discarded, or `undefined` when no Step
   * work was admitted. Throwing marks the engine stopped.
   */
  rollbackStep?(): { nextDeadline: bigint | undefined } | undefined;
  timerArgs(timer: Pick<Timer, 'args'>): V[];
};
