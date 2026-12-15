---
type: feat
scope: store
breaking: true
---

Put the store behind an experimental storage backend contract, with SQLite as its first backend. The store checks every definition, value and query, then hands the operation to the backend. Import the contract from `@odgn/ecs/experimental/store` (`StoreBackend`, `sqliteBackend`) or use the `OdgnEcs.Store` behaviour. It may change in any release until a second backend has used it. Store and World results are unchanged.

- **Elixir:** the World struct is now `%OdgnEcs{backend, state, components}`. Replace `world.conn` and matches on `%OdgnEcs{conn: conn}` with `OdgnEcs.SQLite.conn!(world)`. `OdgnEcs.open/2` takes a `backend:` option and defaults to `OdgnEcs.SQLite`. `OdgnEcs.entities/1` lists every entity.
- **Elixir:** `OdgnEcs.Component.encode/2` is now `check/2`, which returns ECS values (booleans, JSON terms) rather than SQLite-encoded ones. The SQL helpers that were in `OdgnEcs.Component` (`table/1`, `create_sql`, `change_sql`, `index_sql`, `cascade_sql`, `query_value`, `decode` and the rest) are now private to `OdgnEcs.SQLite`.
- **TypeScript:** `Store` gains `backend`. `store.db` and `world.db` still give the SQLite connection, and throw on any other backend. `openStore` takes a database or a `StoreBackend`. New Store functions: `begin`, `commit`, `rollback`, `savepoint`, `release`, `rollbackTo`, `entities`, `closeStore` and `discardChanges`. `normalise` and `defaultValue` return checked ECS values; `encode` and `storedDefault` still return SQLite's encoding.
