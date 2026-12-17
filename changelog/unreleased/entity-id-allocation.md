---
type: fix
scope: store
breaking: true
---

Keep automatic Entity IDs increasing until the Store closes. A live Script Group can now give a fresh Handle to an Entity created after deletion or rollback. Hosts that relied on reusing the highest ID should use the ID returned by creation. Reopening starts from the largest surviving ID and requires no World file upgrade.

Failed Builds and dry-run Migrations also consume IDs. A retry can assign different IDs, so look up named Entities by Definition name after the Build or Migration succeeds.

Backend authors should use `entityAllocation(largestLiveId, insert)` from `@odgn/ecs/experimental/store` once per open TypeScript backend. It supplies `createEntity` and `insertEntity`, replacing `ensureEntity` and keeping the counter outside rollback. Elixir backends now implement `largest_entity_id/1` and `insert_entity/2` in place of `create/1` and `ensure_entity/2`. Both Stores report `invalid_value` when IDs run out.

The exported SQLite `Database` interface no longer has `addEntity()`. Use the Store’s `createEntity` so allocation and Handle tracking stay in sync.
