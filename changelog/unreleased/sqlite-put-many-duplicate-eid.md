---
type: fix
scope: store
---

Check each row's `eid` References in SQLite `put_many` even when the batch repeats an Entity ID, instead of letting a later row in the same statement overwrite an earlier dangling Reference before SQLite validates foreign keys.
