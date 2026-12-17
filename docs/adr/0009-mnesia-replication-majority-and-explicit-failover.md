# Mnesia replication requires majority and explicit Host failover

[ADR 0004](0004-separate-worlds-from-storage-backends.md#distribution) allows a Host to replicate a single World across OTP nodes for recovery while keeping one Writer at a time, requiring a majority for writes, stopping writes whenever ownership is uncertain, and fencing stale Writers with an atomically checked `writer_generation`. [ADR 0007](0007-mnesia-stages-in-memory-and-persists-dirty-records.md) keeps `odgn_ecs` free of automatic Mnesia startup or shutdown and serves reads from a local ETS working copy.

**Multi-replica `OdgnEcs.Mnesia` tables require Mnesia's `majority: true` setting and flush writes through `:mnesia.sync_transaction/1`.** `OdgnEcs.Mnesia.ensure_tables/1` accepts explicit `replicas:` and `majority:` options (defaulting `majority: true` when `length(replicas) > 1` and rejecting `majority: false`), and `open/2`, `delete_world/2` and `retire_world/2` refuse any existing multi-replica table that lacks `majority: true`. Because every write, generation bump, and atomic generation check calls `:mnesia.wread/1` inside `:mnesia.sync_transaction/1`, an isolated minority node immediately aborts with `%OdgnEcs.Error{kind: :no_majority}` and cannot commit or open a Writer during a partition or after reconnecting while Mnesia reports `:inconsistent_database`.

**Authoritative reads gate on `OdgnEcs.Mnesia.check_authority/2` rather than checking Mnesia on every ETS read.** Inside a Step, reads stay fast on the ETS working copy (ADR 0007). At the Host Writer boundary, `check_authority/1` performs a fast local quorum check (`quorum_status/1`) so an isolated Writer stops serving authoritative reads immediately when quorum is lost, and `check_authority(world, verify_generation: true)` confirms the persisted `writer_generation` inside a majority-checked transaction (`:stale_writer` or `:no_majority`).

**Failover, partition recovery, and older-backup retirement are explicit Host operations.** Automatic promotion and live migration remain out of scope:

- **Promotion:** the Host opens the World on a surviving majority Replica via `OdgnEcs.open(backend: OdgnEcs.Mnesia, table: ..., world_id: ...)` (with optional `min_generation:` failing with `:authority_required` if stale), advancing `writer_generation` atomically and updating `OdgnEcs.Router`. Any competing Writer holding an older generation fails its next commit with `%OdgnEcs.Error{kind: :stale_writer}` and stops its engine ([ADR 0006](0006-retry-storage-without-repeating-a-step.md)).
- **Partition recovery:** because Mnesia requires restarting Mnesia (or the node) after `:mnesia.set_master_nodes/2` to reload a partitioned minority Replica, and `odgn_ecs` never stops or starts Mnesia itself (ADR 0007), recovery splits into `prepare_resync/3` (refusing if any local Writer holds the table, then setting master nodes), Host-driven Mnesia/node restart, and `complete_resync/2` (waiting for the table, verifying majority before clearing `master_nodes` back to `[]`).
- **Restoring an older backup:** `OdgnEcs.Mnesia.retire_world/2` atomically bumps `{world_id, :meta}.writer_generation` and deletes all World state rows while preserving `{world_id, :meta}` as the generation floor. Prior Writers are immediately fenced with `:stale_writer`, and `OdgnEcs.restore/3` atomically rejects any `:writer_generation` less than or equal to the retired floor with `:authority_required`.

## Considered options

- **Check Mnesia `:active_replicas` on every `OdgnEcs.get/3` and `query/2`.** Slows hot in-Step ECS queries and forces read APIs without error tuples to raise. Rejected in favour of `check_authority/2` at the Host Writer boundary.
- **Have a single `resync_replica/3` helper call `:mnesia.stop/0` and `:mnesia.start/0`.** Violates ADR 0007 by restarting Mnesia for every unrelated table on the BEAM node. Rejected in favour of `prepare_resync/3` + Host restart + `complete_resync/2`.
- **Add a `:replace` option to shared `OdgnEcs.Transfer.restore/3` for older-backup restores.** Would alter the cross-language Store API (ADR 0001) for a Mnesia-specific multi-node fencing flow. Rejected in favour of `OdgnEcs.Mnesia.retire_world/2`, which composes cleanly with unchanged `OdgnEcs.restore/3`.

## Consequences

- `OdgnEcs.Mnesia` adds Elixir-only error kinds `:no_majority` and `:stale_writer` (documented in [`spec/README.md`](../../spec/README.md#language-specific-extensions)).
- On `:disc_copies` replicated tables, `:mnesia.sync_transaction/1` ensures every active Replica in the majority applies the commit before returning, and local `:mnesia.sync_log/0` flushes the Writer's disk log without risking false Writer invalidation if a minority peer flaps mid-RPC.
- Hosts must use `retire_world/2` rather than `delete_world/2` before restoring an older backup so the persisted `writer_generation` floor is never erased.
