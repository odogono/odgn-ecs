---
type: feat
scope: engine
breaking: true
---

Use `@odgn/ecs` or `odgn_ecs` for the store, EDL and engine. Remove the separate engine and Elixir EDL dependencies. Import the TypeScript engine from `@odgn/ecs/engine`. Elixir keeps the `OdgnEdl` and `OdgnEcsEngine` module names. Host Steps, Systems and timers can run without NorthTalk. For Script timers, use `timerCapability`, `timerArgs` and `scheduleScriptTimer` from `@odgn/ecs-talk` or `OdgnEcsTalk.Timers` in Elixir.
