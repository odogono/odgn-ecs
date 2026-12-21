---
type: fix
scope: engine
breaking: true
---

Refuse any World time that isn't an integer from `0` to `8,060,514,454,740` ms (and any timer instant outside `−9,007,199,254,740,991..9,007,199,254,740,000` µs) before anything is written, with `TypeError` in TypeScript and `ArgumentError` in Elixir. This applies to Store writes, engine start time, `step` with `at`, `advance`, and timer scheduling, while keeping TypeScript's separate Frame time in `ecs_meta` fractional.

Migration note: callers in both languages must pass integer World times in `0..8,060,514,454,740` ms and integer timer instants in `−9,007,199,254,740,991..9,007,199,254,740,000` µs. In TypeScript, fractional, negative, `NaN`, `null`, or out-of-range values now throw `TypeError`. In Elixir, negatives, floats (including whole floats such as `2.0`), `at: nil`, values above `8,060,514,454,740` ms, and timer instants below `−9,007,199,254,740,991` µs or above `9,007,199,254,740,000` µs now raise `ArgumentError` (including on memory and Mnesia backends that previously stored them). Existing SQLite World files that already hold a fractional or invalid `ecs_engine_meta.world_time` get no tolerance and must have `world_time` corrected to a whole integer in range before reading World time or starting the engine.
