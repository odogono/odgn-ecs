---
type: fix
scope: store
---

Remove Component rows for the full cascade closure inside a savepoint before deleting from `entities` on both TypeScript and Elixir SQLite backends, so `restrict` and `cascade` self-references and `restrict` References held by cascade-deleted entities match memory and Mnesia.
