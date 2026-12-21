# The ECS engine

Use `createEngine(world.store)` to run transactional Steps, Systems and Host timers without NorthTalk. Pass `undefined` as the second argument to supply options without an adapter. The Host provides World time in milliseconds.

For Script Deliveries, install `@odgn/ecs-talk` and pass its adapter to the engine.

```ts
import { createEcsTalk, timerCapability } from '@odgn/ecs-talk';
import { createEngine } from '@odgn/ecs/engine';

const talk = createEcsTalk(world, {
  capabilities: [timerCapability(world.store)]
});
const engine = createEngine(world.store, talk, { systems, onStep: publish });

// one Step: a list of Deliveries, or a function of the Step's handle
const result = await engine.step([{ to: eid, message: 'ring' }], { at: nowMs });

// Each due timer and System gets its own Step. Between them, NorthTalk gets
// one Step if its deadline has arrived or it needs a Pump after commit or rollback.
await engine.advance(nowMs);
engine.nextDeadline();
```

The engine keeps no clock: the Host gives it World time, in milliseconds. World time must be an integer from `0` to `MAX_WORLD_TIME` (`8,060,514,454,740` ms) inclusive (the last whole millisecond whose timer instant in microseconds since the Unix epoch stays within ±(2^53 − 1), falling in 2255). Passing an invalid start `worldTime`, `step` `at`, `advance` time, or `putWorldTime` value — including negatives, fractions, `NaN`, or values above the bound — throws `TypeError` before anything is written or the engine's time changes. The separate Frame time in `ecs_meta` stays fractional.

It keeps its state in the same tables as Elixir: `ecs_engine_meta`, `ecs_engine_timers` and `ecs_engine_waiting` (Hero World ADR 0022). A timer's `at` must be an integer from `MIN_TIMER_AT` (`−9,007,199,254,740,991` µs) to `MAX_TIMER_AT` (`9,007,199,254,740,000` µs) inclusive, or `scheduleTimer` throws `TypeError` before writing. `@odgn/ecs/engine` exports `MAX_WORLD_TIME`, `MIN_TIMER_AT`, `MAX_TIMER_AT`, `isWorldTime` and `isTimerAt` alongside `EPOCH_US`. A timer's args are stored in NorthTalk's Value Encoding, which both languages write the same way.

`scheduleTimer` from `@odgn/ecs/engine` takes encoded arguments and defaults to the empty list. When passing NorthTalk Values, use `scheduleScriptTimer` from `@odgn/ecs-talk`. That package also exports `timerArgs` to decode them.

Custom adapters can implement optional `beginStep`, `commitStep`, and `rollbackStep` hooks on `EngineAdapter` (as `@odgn/ecs-talk` does) so a rolled-back Step discards Script work it admitted without disturbing previously committed Waiting inputs.

With [System recording](api.md#recording-system-execution) enabled, a System scheduled by `advance` uses engine World time. Its outcome is `fulfilled` or `rejected` after the await, or `threw` for a synchronous throw. Calling `runSystem` directly inside a Step still uses caller time and records the synchronous return or throw. The Step can subsequently roll back in either case.

## How it differs from `OdgnEcsEngine`

- **Async Steps:** `step` and `advance` return promises, because a Request's outcome settles as a promise (see `@odgn/ecs-talk`). Run one Step at a time: the engine is the World's single writer (Hero World ADR 0011).
- **A mutable engine:** `step` and `advance` update the engine in place rather than returning a new one.
- **No telemetry and no test faults:** there are no `:telemetry`, `:metadata` or `:fault` options, and a failed `COMMIT` throws instead of exiting a process.
