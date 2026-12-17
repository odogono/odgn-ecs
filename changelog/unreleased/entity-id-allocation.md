---
type: fix
scope: store
breaking: true
---

Keep automatic Entity IDs increasing until the Store closes. A live Script Group can now give a fresh Handle to an Entity created after deletion or rollback. Hosts that relied on reusing the highest ID should use the ID returned by creation. Reopening starts from the largest surviving ID and requires no World file upgrade.
