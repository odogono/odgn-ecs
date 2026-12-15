import type { Eid, Store } from '../store';
import type { StoredWaiting } from '../store/backend';

/**
 * Ensures the engine's storage is ready through the Store backend (World
 * time, timers and Waiting inputs).
 */
export const ensureTables = (store: Store) => store.backend.engine.ensure();

/** World time at the last commit, in milliseconds: 0 for a new World */
export const storedWorldTime = (store: Store): number =>
  store.backend.engine.worldTime();

export const putWorldTime = (store: Store, ms: number) =>
  store.backend.engine.setWorldTime(ms);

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
 * decides what to tell their actors (ADR 0014).
 */
export const takeWaiting = (store: Store): WaitingRow[] =>
  store.backend.engine.takeWaiting();
