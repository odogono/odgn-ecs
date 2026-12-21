import type { Eid, Store } from '../store';
import type { StoredTimer } from '../store/backend';
import { checkTimerAt } from '../store/time';
import type { EngineAdapter } from './adapter';

/**
 * Durable timers on World time, stored through the Store backend (Hero World ADR 0022),
 * as in `OdgnEcsEngine.Timers`. A timer belongs to an entity, its owner, and
 * goes when the owner is deleted. It is scoped to its owner, a script name
 * and its own name: storing one with the same three replaces it atomically.
 * `at` is in microseconds since the Unix epoch; `args` are encoded Values.
 */
export type Timer = StoredTimer;

export type NewTimer = {
  /** Encoded arguments, defaulting to the empty list. For NorthTalk Values use @odgn/ecs-talk's scheduleScriptTimer. */
  args?: string;
  at: number;
  message: string;
  name: string;
  owner: Eid;
  script: string;
};

/** Removes the timer of this owner, script and name, if there is one */
export const cancelTimer = (
  store: Store,
  owner: Eid,
  script: string,
  name: string
) => store.backend.engine.cancelTimer(owner, script, name);

/** Stores a timer, atomically replacing one of the same owner, script and name */
export const scheduleTimer = (store: Store, t: NewTimer) => {
  const at = checkTimerAt(t.at);
  if (t.args !== undefined && typeof t.args !== 'string') {
    throw new TypeError('timer args must be encoded');
  }
  return store.backend.engine.scheduleTimer({
    args: t.args ?? '[]',
    at,
    message: t.message,
    name: t.name,
    owner: t.owner,
    script: t.script
  });
};

/** The timers due at or before `nowUs`, earliest first, then oldest first */
export const dueTimers = (store: Store, nowUs: number) =>
  store.backend.engine.listTimers({ dueAt: nowUs });

/** Every timer stored under `script`, oldest first */
export const timersOf = (store: Store, script: string) =>
  store.backend.engine.listTimers({ script });

/** Every timer `owner` has, oldest first */
export const timersOwnedBy = (store: Store, owner: Eid) =>
  store.backend.engine.listTimers({ owner });

/** Whether the exact scheduled timer `id` still exists */
export const timerExists = (store: Store, id: number): boolean =>
  store.backend.engine.listTimers({ id }).length > 0;

/** When the earliest timer falls due, in microseconds, or undefined */
export const nextTimerAt = (store: Store): number | undefined =>
  store.backend.engine.nextTimerAt();

/** Removes a timer without delivering it */
export const removeTimer = (store: Store, timer: Pick<Timer, 'id'>) =>
  store.backend.engine.removeTimer(timer.id);

/** Removes a due timer and delivers its message to its owner */
export const fireTimer = <V>(
  talk: EngineAdapter<V>,
  store: Store,
  timer: Timer
) => {
  removeTimer(store, timer);
  return talk.deliver(timer.owner, timer.message, talk.timerArgs(timer));
};
