# @odgn/ecs

The ECS core: the Store, EDL, the engine and the memory backend. SQLite storage is the separate `@odgn/ecs-sqlite` package (`impl/ts/ecs-sqlite`). Components are defined with `defineComponent` and stored in per-component tables; `world.flush()` writes pending changes.

**Parity with `impl/elixir/odgn_ecs` (Hero World ADR 0019).** The two share a World layout and the cases in `corpus/`; `corpus/README.md` lists the runners in each package. A change to the store (`src/store/`) or to EDL or the engine lands in both languages in the same PR, with a `corpus/` case when the suite can say it.

- `src/store/`: the store, a port of `OdgnEcs` over the shared layout; `src/world/index.ts`: the World; `src/entity/`: queries and entity loading; `src/inspect/`: read-only World and Entity inspection; `src/component/`: definitions and the change-tracking proxy; `src/store/system.ts`: Systems, as `OdgnEcs.System` (re-exported from `src/system/`); `src/edl/`: the EDL parser and loader; `src/engine/`: Steps, timers and Systems (see `docs/engine.md`). Script integration tests live in `ecs-talk`. `src/events/`: persistent events; `src/loop/`: the Frame loop.
- Imports inside the package are relative (`../component`), not aliases, so other packages can typecheck the sources.
- The API, and how changes, proxies and flush behave: `docs/api.md`. Read it before `src/world/index.ts`.
- EDL, the world-description language: `docs/EDL.md`. How component types are inferred: `docs/type-inference.md`.
- `src/edl/parser.ts` is generated from `src/edl/edl.peggy` by `bun run generate:edl`; edit the grammar, not the parser.
