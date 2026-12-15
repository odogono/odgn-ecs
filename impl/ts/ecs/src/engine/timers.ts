import type { Eid, Store } from '../store';
import type { EngineAdapter } from './adapter';

/**
 * Durable timers on World time, kept in `ecs_engine_timers` (ADR 0022),
 * as in `OdgnEcsEngine.Timers`. A timer belongs to an entity, its owner, and goes
 * when the owner is deleted. It is scoped to its owner, a script name and
 * its own name: storing one with the same three replaces it. `at` is in
 * microseconds since the Unix epoch; `args` are encoded Values.
 */
export type Timer = {
  args: string;
  at: number;
  id: number;
  message: string;
  name: string;
  owner: Eid;
  script: string;
};

export type NewTimer = {
  /** Encoded arguments, defaulting to the empty list. For NorthTalk Values use @odgn/ecs-talk's scheduleScriptTimer. */
  args?: string;
  at: number;
  message: string;
  name: string;
  owner: Eid;
  script: string;
};

const COLUMNS = 'id, owner, script, name, at, message, args';

const select = (store: Store, where: string, args: unknown[] = []) =>
  (args.length > 0
    ? store.db.query(`SELECT ${COLUMNS} FROM ecs_engine_timers ${where}`, args)
    : store.db.query(
        `SELECT ${COLUMNS} FROM ecs_engine_timers ${where}`
      )) as Timer[];

/** Removes the timer of this owner, script and name, if there is one */
export const cancelTimer = (
  store: Store,
  owner: Eid,
  script: string,
  name: string
) =>
  store.db.exec(
    'DELETE FROM ecs_engine_timers WHERE owner = ?1 AND script = ?2 AND name = ?3',
    [owner, script, name]
  );

/** Stores a timer, replacing one of the same owner, script and name */
export const scheduleTimer = (store: Store, t: NewTimer) => {
  if (t.args !== undefined && typeof t.args !== 'string') {
    throw new TypeError('timer args must be encoded');
  }
  cancelTimer(store, t.owner, t.script, t.name);
  store.db.exec(
    'INSERT INTO ecs_engine_timers (owner, script, name, at, message, args) ' +
      'VALUES (?1, ?2, ?3, ?4, ?5, ?6)',
    [t.owner, t.script, t.name, t.at, t.message, t.args ?? '[]']
  );
};

/** The timers due at or before `nowUs`, earliest first, then oldest first */
export const dueTimers = (store: Store, nowUs: number) =>
  select(store, 'WHERE at <= ?1 ORDER BY at, id', [nowUs]);

/** Every timer stored under `script`, oldest first */
export const timersOf = (store: Store, script: string) =>
  select(store, 'WHERE script = ?1 ORDER BY id', [script]);

/** Every timer `owner` has, oldest first */
export const timersOwnedBy = (store: Store, owner: Eid) =>
  select(store, 'WHERE owner = ?1 ORDER BY id', [owner]);

/** When the earliest timer falls due, in microseconds, or undefined */
export const nextTimerAt = (store: Store): number | undefined => {
  const [row] = store.db.query(
    'SELECT min(at) AS at FROM ecs_engine_timers'
  ) as { at: number | null }[];
  return row?.at ?? undefined;
};

/** Removes a timer without delivering it */
export const removeTimer = (store: Store, timer: Pick<Timer, 'id'>) =>
  store.db.exec('DELETE FROM ecs_engine_timers WHERE id = ?1', [timer.id]);

/** Removes a due timer and delivers its message to its owner */
export const fireTimer = <V>(
  talk: EngineAdapter<V>,
  store: Store,
  timer: Timer
) => {
  removeTimer(store, timer);
  return talk.deliver(timer.owner, timer.message, talk.timerArgs(timer));
};
