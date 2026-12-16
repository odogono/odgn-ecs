---
type: feat
scope: engine
---

Move engine state (World time, timers and Waiting inputs) behind the Store backend contract in both TypeScript and Elixir, recheck due timers before firing during `advance`, and enforce ADR 0006 commit/stop semantics.
