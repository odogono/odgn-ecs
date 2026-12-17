# Mnesia stages in memory and persists dirty records

[ADR 0004](0004-separate-worlds-from-storage-backends.md) places an optional Mnesia storage backend in `odgn_ecs` for persistence and future multi-node distribution, and [ADR 0006](0006-retry-storage-without-repeating-a-step.md) requires that Mnesia transaction retries never repeat Steps, Systems, Scripts or Host callbacks.

**`OdgnEcs.Mnesia` keeps an ETS-backed working copy for reads, queries, Change sets and nested savepoints, and flushes only dirty granular records inside `:mnesia.transaction/1` on commit.** Because all application code runs against the staged working copy before `:mnesia.transaction/1` executes, Mnesia can restart its commit transaction on lock contention without repeating application work. Outside an explicit transaction, each mutation commits its dirty records immediately. If a commit aborts, the working copy reverts to the last committed snapshot.

**Each namespace uses one Mnesia `:set` table, defaulting to `:odgn_ecs_mnesia` and configurable via `table:`.** Records are keyed by `{world_id, key}` with tagged subkeys per state category (metadata, definitions, entities, component rows, System schedules, EDL history, engine state and Host collections). A single fixed default table avoids dynamic BEAM atom allocation and schema-transaction churn for single-node Worlds, while the `table:` seam lets a Host isolate a replicated World onto its own table with its own replica node list and Mnesia `majority: true` check later.

**Each World's Mnesia metadata persists a layout version marker and a `writer_generation` from single-node day one.** Opening an existing World increments `writer_generation`, Restore writes the Host-supplied generation (rejecting stale generations), and every commit checks `stored_generation == active_generation` atomically inside `:mnesia.transaction/1`. A local lock server (`OdgnEcs.Mnesia.WriterLock`) supervised by `OdgnEcs.Application` (independent of Mnesia startup) enforces a single active Writer per `{table, world_id}` on the node and releases the lease automatically on `close/1` (from any process holding the handle) or owning-process exit.

## Considered options

- **Read and write Mnesia tables directly during a Step.** Mnesia has no nested savepoints, and executing application code inside `:mnesia.transaction/1` would repeat Scripts and Host callbacks whenever Mnesia restarts a transaction. Rejected.
- **Persist one whole-World record per commit.** Simpler to implement, but rewrites and logs the entire World to Mnesia's `disc_copies` log on every Step (`O(World size)` write amplification). Rejected in favour of dirty-tracked granular records (`O(changes)` per commit).
- **One Mnesia table per World (or one table per component).** Creating tables per World or component allocates dynamic BEAM atoms and adds Mnesia schema-transaction overhead on open and redefinition. Keeping one `:set` table per namespace with an optional `table:` override gives isolation when needed for replication without dynamic atoms by default.
- **Defer `writer_generation` metadata until multi-node failover.** Adding the layout version and generation field now avoids an on-disk Mnesia migration when replication and explicit failover arrive.

## Consequences

- `odgn_ecs` does not add `:mnesia` to `extra_applications` and never configures `:dir`, creates schemas, or starts Mnesia; ordinary memory opens remain independent of Mnesia.
- Opening a Mnesia World defaults to `storage: :disc_copies` and refuses to fall back to `:ram_copies` if the node lacks a disk schema or if the table already exists with a different storage type.
- `Transfer.restore/3` passes `:writer_generation` to backends that implement the optional `set_writer_generation/2` callback, and `set_world_id/2` atomically hands off the Writer lock and refuses to clobber an existing or active target World ID.
