---
type: fix
scope: store
breaking: true
---

Refuse transaction misuse the same way on every backend. `begin` with a transaction or savepoint already open, `commit` or `rollback` with nothing open, and `release` or `rollback_to` with a name that isn't open now fail with `invalid_transaction` and change nothing. Savepoint names are now case-sensitive on SQLite, as they already were on memory and Mnesia. In Elixir on SQLite, releasing or rolling back to an outermost savepoint with others still open inside it no longer leaves the World reporting `busy`.

Migration note:

- **Memory and Mnesia Hosts:** `begin` no longer nests, and `commit` with nothing open no longer succeeds. Open a savepoint to nest. This includes running a Step inside a transaction the Host opened, which SQLite already refused.
- **Hosts that match on error codes:** misuse now reports `invalid_transaction` in place of `memory`, `sqlite` or `mnesia`. In Elixir, a Step that meets an open transaction raises `OdgnEcs.Error` instead of `MatchError`.
