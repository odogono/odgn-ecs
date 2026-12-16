---
type: feat
scope: store
---

Add transactional Host collections (`defineCollection`/`define_collection`, `hostCollections`/`host_collections`, `hostGet`/`host_get`, `hostPut`/`host_put`, `hostDelete`/`host_delete`, `hostScan`/`host_scan`, `hostCount`/`host_count`) across memory and SQLite backends with typed `string` (UTF-8 byte order) and safe `int` keys, JSON-compatible values distinguishing stored `null` from missing keys, and full transaction/savepoint rollback.
