---
type: feat
scope: store
---

Add pull-based Query subscriptions (`subscribeQuery` in TypeScript, `OdgnEcs.subscribe/2` and `OdgnEcs.Subscription` in Elixir) that observe committed query changes across memory, SQLite and Elixir Mnesia with coalesced O(|changed| log N) deltas, Entity lifetime tracking, pagination, bounded retention and explicit resynchronisation.
