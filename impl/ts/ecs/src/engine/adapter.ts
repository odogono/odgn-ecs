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
  timerArgs(timer: Pick<Timer, 'args'>): V[];
};
