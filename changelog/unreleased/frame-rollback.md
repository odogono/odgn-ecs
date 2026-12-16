---
type: fix
scope: store
---

Rolling back a transaction opened by a savepoint no longer skips the next due TypeScript FrameSystem. Rollback also restores the Change set discard interval and the schedules of Frame loops created during the transaction.

The Store now releases its references to Frame loops when the enclosing transaction ends, so discarded loops can be garbage collected.
