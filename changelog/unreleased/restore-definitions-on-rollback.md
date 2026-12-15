---
type: fix
scope: store
---

Restore the Store's Component Definitions when a transaction or savepoint rolls back, in both TypeScript and Elixir. After `rollback` or `rollbackTo` / `rollback_to`, Store lookups match the World's definitions as they were before the transaction or savepoint, including for released inner savepoints undone by an outer rollback. In Elixir, `OdgnEcs.rollback/1` and `OdgnEcs.rollback_to/2` keep returning `:ok`, copies of the same open World share a definition cache, and `OdgnEcs.definitions/1` returns the current definitions by name (`world.components` remains a compatibility snapshot).
