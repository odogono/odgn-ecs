---
type: fix
scope: store
---

Rolling back a transaction opened by a savepoint no longer skips the next due TypeScript FrameSystem. Rollback also restores the Change set discard interval and the schedules of Frame loops created during the transaction.

The TypeScript Store now coordinates rollback internally. The undocumented `onStoreTransaction` and `StoreTxListener` exports have been removed from `@odgn/ecs/store`.
