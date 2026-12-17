---
type: fix
scope: store
---

Refuse to snapshot a SQLite World whose custom table is named like a JavaScript built-in, such as `constructor`, unless the Host maps or ignores it explicitly, instead of silently leaving its rows out.
