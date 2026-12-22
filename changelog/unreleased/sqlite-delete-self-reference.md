---
type: fix
scope: store
---

Deleting an entity on SQLite no longer fails with `referenced` when the only `restrict` References to it are its own or belong to entities its deletion cascades away.
