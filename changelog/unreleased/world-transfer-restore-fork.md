---
type: feat
scope: store
---

Add lossless World transfer (`snapshotWorld` / `OdgnEcs.snapshot/2`), Restore (`restoreWorld` / `OdgnEcs.restore/3`), and isolated Fork (`forkWorld` / `OdgnEcs.fork/3`) across memory and SQLite backends, preserving entity IDs, components, References, EDL history, clocks, schedules, timers, Host collections, and receipts while requiring fresh Writer authority on Restore and explicit mappings for custom SQLite tables.
