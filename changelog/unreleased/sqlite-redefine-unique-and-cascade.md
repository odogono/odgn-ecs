---
type: fix
scope: store
---

Rebuild SQLite Component tables when a redefinition drops a `unique` or `eid` property, and drop old `cascade` delete triggers before rebuilding so changing or dropping a `cascade` Reference property succeeds on both TypeScript and Elixir SQLite backends.
