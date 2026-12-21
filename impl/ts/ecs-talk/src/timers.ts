import {
  ScriptError,
  decodeValue,
  defineCapability,
  encodeValue,
  list,
  nothing,
  shape,
  type Call,
  type Value
} from '@northtalk/ts/lean';
import {
  cancelTimer,
  scheduleTimer,
  type NewTimer,
  type Timer
} from '@odgn/ecs/engine';
import { MAX_TIMER_AT, MIN_TIMER_AT } from '@odgn/ecs/experimental/store';
import type { Store } from '@odgn/ecs/store';

import type { EcsTalk } from './ecs-talk';

/** Schedules a timer with NorthTalk Values as arguments. */
export const scheduleScriptTimer = (
  store: Store,
  timer: Omit<NewTimer, 'args'> & { args?: readonly Value[] }
) =>
  scheduleTimer(store, {
    ...timer,
    args: encodeValue(list(...(timer.args ?? [])))
  });

// A list Value's items; NorthTalk lists count from 1
const items = (v: Value): Value[] =>
  Array.from({ length: v.length }, (_, i) => v.index(i + 1));

/** A timer's args, as the Values they were stored from */
export const timerArgs = (timer: Pick<Timer, 'args'>): Value[] =>
  items(decodeValue(timer.args));

// A timer a Run sets belongs to the entity its Delivery went to
const ownerOf = (talk: EcsTalk, call: Call<unknown>) => {
  const receiver = talk.delivery(call)?.receiver;
  if (receiver === undefined) {
    throw new ScriptError(
      'invalid value',
      'A timer needs a Run delivered to an entity'
    );
  }
  return talk.requireCurrent(receiver);
};

/**
 * The `timer` Capability, for `createEcsTalk`'s `capabilities`: `schedule
 * name, at, message, args` and `cancel name`, for the entity the Run was
 * delivered to.
 */
export const timerCapability = (store: Store) => (talk: EcsTalk) =>
  defineCapability(
    'timer',
    {
      cancel: {
        args: [shape.text],
        cost: { fuel: 1 },
        fire: (call, name) =>
          cancelTimer(
            store,
            ownerOf(talk, call),
            talk.scriptName(call.scriptName),
            name
          ),
        mode: 'fire-and-forget',
        segmentBound: true
      },
      schedule: {
        args: [shape.text, shape.any, shape.text, shape.any],
        cost: { fuel: 1 },
        fire: (call, name, at, message, args) => {
          const us = at.asInstant();
          if (us === undefined) {
            throw new ScriptError('invalid value', `${at} is not an Instant`);
          }
          if (us < BigInt(MIN_TIMER_AT) || us > BigInt(MAX_TIMER_AT)) {
            throw new ScriptError(
              'invalid value',
              `Timer instant ${us} is outside the supported range`
            );
          }
          scheduleScriptTimer(store, {
            args: args === nothing ? [] : items(args),
            at: Number(us),
            message,
            name,
            owner: ownerOf(talk, call),
            script: talk.scriptName(call.scriptName)
          });
        },
        mode: 'fire-and-forget',
        segmentBound: true
      }
    },
    { coordinator: () => talk.segmentCoordinator }
  );
