import { StoreError, type Eid, type Store } from '../store';
import type {
  PruneReceiptsOptions,
  StoredReceipt,
  StoredWaiting
} from '../store/backend';
import { checkWorldTime } from '../store/time';

export type { PruneReceiptsOptions, StoredReceipt as StepReceipt };

/**
 * Ensures the engine's storage is ready through the Store backend (World
 * time, timers, Waiting inputs and Step receipts).
 */
export const ensureTables = (store: Store) => store.backend.engine.ensure();

/** World time at the last commit, in milliseconds: 0 for a new World */
export const storedWorldTime = (store: Store): number =>
  store.backend.engine.worldTime();

export const putWorldTime = (store: Store, ms: number) =>
  store.backend.engine.setWorldTime(checkWorldTime(ms));

export const insertWaiting = (
  store: Store,
  actor: Eid | undefined,
  input: string
): number => store.backend.engine.insertWaiting(actor ?? null, input);

export const deleteWaiting = (store: Store, id: number) =>
  store.backend.engine.deleteWaiting(id);

/** A Waiting input as a restart reports it */
export type WaitingRow = StoredWaiting;

/**
 * Takes the Waiting inputs left from before a restart, oldest first, and
 * clears them: their Runs ended with the process that ran them, so the Host
 * decides what to tell their actors (Hero World ADR 0014).
 */
export const takeWaiting = (store: Store): WaitingRow[] =>
  store.backend.engine.takeWaiting();

export const checkIdempotencyKey = (key: unknown): string => {
  if (typeof key !== 'string' || key.length === 0 || !key.isWellFormed()) {
    throw new StoreError(
      'invalid_value',
      'Step idempotency key must be a non-empty valid UTF-8 string.'
    );
  }
  return key;
};

/** Reads a committed Step receipt by Idempotency key, or undefined if absent */
export const getReceipt = (
  store: Store,
  key: string
): StoredReceipt | undefined =>
  store.backend.engine.getReceipt(checkIdempotencyKey(key));

/** Lists all committed Step receipts in the World, ordered by key ascending */
export const listReceipts = (store: Store): StoredReceipt[] =>
  store.backend.engine.listReceipts();

export const putReceipt = (store: Store, receipt: StoredReceipt) =>
  store.backend.engine.putReceipt(receipt);

/**
 * Explicitly prunes committed Step receipts from the World and returns the
 * number removed. Once a key is pruned, submitting it again can run a new Step
 * (ADR 0004).
 */
export const pruneReceipts = (
  store: Store,
  options: PruneReceiptsOptions = {}
): number => {
  for (const opt of Object.keys(options)) {
    if (opt !== 'keys' && opt !== 'beforeWorldTime') {
      throw new StoreError(
        'invalid_value',
        `Unknown pruneReceipts option '${opt}'.`
      );
    }
  }
  if (options.keys !== undefined) {
    if (!Array.isArray(options.keys)) {
      throw new StoreError(
        'invalid_value',
        'pruneReceipts keys must be an array.'
      );
    }
    for (const key of options.keys) {
      checkIdempotencyKey(key);
    }
  }
  if (
    options.beforeWorldTime !== undefined &&
    (typeof options.beforeWorldTime !== 'number' ||
      !Number.isSafeInteger(options.beforeWorldTime))
  ) {
    throw new StoreError(
      'invalid_value',
      'pruneReceipts beforeWorldTime must be a safe integer.'
    );
  }
  return store.backend.engine.pruneReceipts(options);
};
