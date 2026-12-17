# Mnesia storage (`OdgnEcs.Mnesia`)

`odgn_ecs` includes a single-node and replicated Mnesia storage backend (`OdgnEcs.Mnesia`) so an Elixir Host can persist and replicate Worlds with Erlang/OTP alone ([ADR 0004](../../../docs/adr/0004-separate-worlds-from-storage-backends.md), [ADR 0007](../../../docs/adr/0007-mnesia-stages-in-memory-and-persists-dirty-records.md), [ADR 0009](../../../docs/adr/0009-mnesia-replication-majority-and-explicit-failover.md)).

Ordinary `OdgnEcs.open/0` memory Worlds remain independent of Mnesia: `odgn_ecs` does not add `:mnesia` to `extra_applications` and never configures, initializes, starts, or stops Mnesia.

## Host setup

Because Elixir 1.15+ prunes Erlang/OTP applications that are not declared in `mix.exs`, a Host that uses Mnesia must make `:mnesia` available:

- **Host-controlled startup (recommended):** add `included_applications: [:mnesia]` in your Host application's `mix.exs` so `:mnesia` is on the code path and included in releases without being started automatically before you configure `:dir` and create the schema.
- **Config-driven startup:** add `:mnesia` to `extra_applications` in your Host's `mix.exs` and configure `config :mnesia, dir: ~c"/path/to/mnesia"` before boot.
- **One-off scripts and tests:** call `Mix.ensure_application!(:mnesia)` before touching `:mnesia`.

To configure disk-backed single-node persistence under Host control:

```elixir
# 1. Configure Mnesia's directory (charlist) before creating the schema or starting Mnesia.
Application.put_env(:mnesia, :dir, ~c"/var/lib/my_host/mnesia")

# 2. Create the on-disk schema once on a fresh directory.
case :mnesia.create_schema([node()]) do
  :ok -> :ok
  {:error, {_, {:already_exists, _}}} -> :ok
end

# 3. Start Mnesia and (optionally) ensure the ODGN ECS table upfront.
:ok = :mnesia.start()
:ok = OdgnEcs.Mnesia.ensure_tables()
```

If Mnesia is not running when `OdgnEcs.open(backend: OdgnEcs.Mnesia)` is called, opening fails with `%OdgnEcs.Error{kind: :unavailable_backend}` rather than falling back to memory.

## Persistence and RAM-only use

`OdgnEcs.Mnesia` defaults to disk-backed storage (`storage: :disc_copies`) in the `:odgn_ecs_mnesia` table:

```elixir
# Create a new persistent World (generates a UUIDv4 World ID).
{:ok, world} = OdgnEcs.open(backend: OdgnEcs.Mnesia)
world_id = OdgnEcs.world_id(world)

# ... define components, run Steps, commit changes ...
:ok = OdgnEcs.close(world)

# Reopen the same World later (including after restarting Mnesia or the node).
{:ok, world} = OdgnEcs.open(backend: OdgnEcs.Mnesia, world_id: world_id)
```

- **No silent downgrade:** if the node has no disk schema (for example, `:mnesia.start/0` ran without `:mnesia.create_schema([node()])`), opening with default `:disc_copies` fails with `%OdgnEcs.Error{kind: :mnesia}`.
- **Explicit RAM-only use:** pass `storage: :ram_copies` explicitly (and use a dedicated `table:` name if the same node also holds disk-backed Worlds):

```elixir
{:ok, world} = OdgnEcs.open(backend: OdgnEcs.Mnesia, table: :ephemeral_worlds, storage: :ram_copies)
```

- Opening an existing table with a mismatched `:storage` option fails with `:mnesia`.

## Isolation, single Writer and restarts

- **World ID isolation:** multiple Worlds share a table cleanly, isolated by **World ID**. Overlapping Entity IDs, Component Definitions, Host collections, timers, and Idempotency keys never mix.
- **Single Writer:** `OdgnEcs.Application` supervises a node-local lock server (`OdgnEcs.Mnesia.WriterLock`, independent of Mnesia) so only one Writer on the same node can open a given `{table, world_id}` at a time (a second local open fails with `:mnesia`). On replicated tables, an explicit remote open promotes a replacement Writer by atomically advancing `writer_generation`, fencing the former Writer with `:stale_writer`. Calling `OdgnEcs.close/1` (even from another process handed the World handle) or exiting the owning process releases the local Writer lock automatically.
- **Writer generation:** each World persists a layout format marker and a `writer_generation` (starting at `1`, incrementing on reopen, and checked atomically inside every Mnesia commit; stale Writers fail with `%OdgnEcs.Error{kind: :stale_writer}`). Read the active generation with `OdgnEcs.Mnesia.writer_generation/1`.
- **Retries and rollbacks:** mutations are staged in an ETS working copy and flushed as dirty granular records inside `:mnesia.transaction/1` (single-node tables) or `:mnesia.sync_transaction/1` (replicated tables) on commit, so Mnesia transaction restarts never re-run Steps, Systems, Scripts, or Host callbacks ([ADR 0006](../../../docs/adr/0006-retry-storage-without-repeating-a-step.md)). If a commit aborts, the working copy reverts to the last committed snapshot and `OdgnEcsEngine` marks itself stopped.
- **Crash durability:** on `:disc_copies` tables, `OdgnEcs.Mnesia` calls `:mnesia.sync_log/0` on commit, open, and delete so committed Steps, Step receipts, and Writer generations survive immediate hard node stops without waiting for Mnesia's delayed-write log flush. If `sync_log` fails after Mnesia has already committed a transaction, the handle keeps its working copy aligned with Mnesia's committed state, invalidates itself against further writes, and returns the error so the Host or `OdgnEcsEngine` stops and reopens from committed state.
- **Restart behaviour:** committed Entities, Components, Definitions, EDL history, World time, System schedules, timers (surviving timers retain their IDs, and newly scheduled timers advance monotonically within an open session), Host collections, Step receipts, and Waiting inputs survive disk-backed restarts. Uncommitted transactions and temporary Change sets are discarded; Waiting inputs are reported abandoned once by `OdgnEcsEngine.Tables.take_waiting/1`.

## Independent Worlds across OTP nodes

A Host can spread independent Worlds across separate OTP nodes without replicating every World ([ADR 0004](../../../docs/adr/0004-separate-worlds-from-storage-backends.md#distribution)). Because `%OdgnEcs{}` and `%OdgnEcsEngine{}` hold node-local ETS tables, each World runs inside a Host-owned Writer process (`GenServer`) on its node, and requests are routed by canonical **World ID** (independent of node names) through `OdgnEcs.Router`.

### Placement and routing (`OdgnEcs.Router`)

`OdgnEcs.Router` is a plain immutable struct with explicit Host-controlled placement (no automatic sharding or cluster gossip):

```elixir
alias OdgnEcs.Router

router =
  Router.new(
    placements: %{
      world_id_a => {:writer_a, :"node_a@127.0.0.1"},
      world_id_b => {:writer_b, :"node_b@127.0.0.1"}
    }
  )

# Route requests by World ID without coupling the ID to the node name.
{:ok, result} = Router.call(router, world_id_a, {:step, input})

# Update placement explicitly when moving a World.
{:ok, router} = Router.place(router, world_id_a, {:writer_a, :"node_c@127.0.0.1"}, replace: true)
```

- `place/3,4` normalises the World ID and refuses accidental overwrites with `:already_placed` unless `replace: true` is passed.
- `call/3,4` defaults to `GenServer.call/3` for OTP server targets (`{name, node}`, `pid`, registered atom, `{:via, ...}`) or invokes 1-arity function targets directly; pass `dispatch: fn target, request, timeout -> ... end` to `Router.new/1` for custom transports.
- Unplaced World IDs return `:unplaced_world`; down or stopped Writers return `:writer_unreachable`; call timeouts return `:writer_timeout` (a timed-out Step may still commit on the Writer, so retry with the same Idempotency key). Application exceptions raised inside the Writer propagate unchanged.

### Node topologies without full replication

Two Mnesia topologies keep independent Worlds isolated without replicating every World:

1. **Independent per-node Mnesia schemas (recommended default):** connect nodes with Erlang distribution (`Node.connect/1`) solely for Host routing, while each node runs its own local Mnesia schema (`:mnesia.create_schema([node()])`) and default `:odgn_ecs_mnesia` table. Stopping or restarting one node has zero impact on Mnesia on any other node.
2. **Node-local tables in a shared Mnesia cluster:** if your Host shares one Mnesia schema across nodes (for example, to replicate selected Worlds later), give each node's un-replicated Worlds its own table name (`table: :worlds_node_a` on `node_a`, `table: :worlds_node_b` on `node_b`). `OdgnEcs.Mnesia.ensure_tables/1` creates local-only copies (`[node()]`), and `OdgnEcs.open/2` and `OdgnEcs.Mnesia.delete_world/2` refuse tables with no local copy on `node()` rather than performing remote-only writes or deletes.

### Runnable multi-node example

Run the two-World, two-Writer OTP `:peer` example from `impl/elixir/odgn_ecs`:

```sh
mix run examples/mnesia_multi_node.exs
```

It boots a gateway node and two independent World nodes on loopback `127.0.0.1`, runs Steps with overlapping Entity IDs and Idempotency keys, and stops and restarts each node independently from disk while the other keeps serving Steps.

## Replicating a World and explicit failover

A single World can be replicated across an odd number of OTP nodes (typically 3) so it survives Writer loss while protecting committed state ([ADR 0004](../../../docs/adr/0004-separate-worlds-from-storage-backends.md#distribution), [ADR 0009](../../../docs/adr/0009-mnesia-replication-majority-and-explicit-failover.md)). Initial Replicas exist for recovery; route authoritative reads and writes through the active **Writer**. Automatic promotion and live migration are out of scope.

### Creating a replicated table

Give each replicated World (or replication group) a dedicated table name with an odd replica list (e.g. 3 nodes). `OdgnEcs.Mnesia.ensure_tables/1` enables Mnesia's `majority: true` check automatically whenever `length(replicas) > 1`, and refuses `majority: false` or any existing multi-replica table lacking `majority: true`:

```elixir
# 1. Host connects nodes, sets :mnesia :dir per node, creates the shared schema, and starts Mnesia on each node:
:ok = :mnesia.create_schema([node_a, node_b, node_c])
# (start Mnesia on node_a, node_b, node_c)

# 2. Ensure the replicated table with majority: true enforced:
:ok = OdgnEcs.Mnesia.ensure_tables(table: :world_alpha, replicas: [node_a, node_b, node_c])
```

- Commits on multi-replica tables flush through `:mnesia.sync_transaction/1` (waiting for every active Replica in the majority) and call `:mnesia.sync_log/0` locally on `:disc_copies`.
- If a node loses strict majority (for example during a `[A] | [B, C]` partition), Mnesia aborts writes and opens with `%OdgnEcs.Error{kind: :no_majority}`, and `OdgnEcsEngine` marks itself stopped ([ADR 0006](../../../docs/adr/0006-retry-storage-without-repeating-a-step.md)).

### Authoritative reads and quorum checks

Because `OdgnEcs.Mnesia` serves in-Step reads from its local ETS working copy (ADR 0007), gate authoritative reads in your Writer process with `OdgnEcs.Mnesia.check_authority/2`:

```elixir
# Authoritative read gate (default verify_generation: true): verifies strict
# majority and persisted writer_generation inside a majority-checked Mnesia
# transaction so neither an isolated nor a superseded Writer can serve stale reads.
with :ok <- OdgnEcs.Mnesia.check_authority(world) do
  {:ok, OdgnEcs.get(world, eid, "wallet")}
end
```

- By default (`verify_generation: true`), `check_authority/1` runs a majority-checked Mnesia transaction, returning `{:error, %OdgnEcs.Error{kind: :no_majority}}` when quorum is unavailable and `{:error, %OdgnEcs.Error{kind: :stale_writer}}` if another Writer has already taken over.
- Local-only diagnostics (`OdgnEcs.Mnesia.quorum_status/1` or `check_authority(world, verify_generation: false)`) inspect local `:active_replicas` without a Mnesia transaction. Note that local `:active_replicas` only updates after Erlang detects peer loss (up to `net_ticktime`, which defaults to 60 seconds; tune `-kernel net_ticktime` for faster disconnect detection) and cannot detect a superseded Writer on a healthy cluster. Reserve local-only checks for diagnostics, not authoritative read gating.

### Explicit failover and promotion

When the current Writer fails or is isolated in a minority:

1. **Confirm majority** on the candidate Replica with `OdgnEcs.Mnesia.quorum_status(table)` (`has_majority?: true`).
2. **Promote explicitly** on the majority Replica by opening the World (optionally passing `min_generation:` to assert a generation floor; a stale floor fails with `:authority_required`):
   ```elixir
   {:ok, world} = OdgnEcs.open(backend: OdgnEcs.Mnesia, table: :world_alpha, world_id: world_id)
   ```
   Opening atomically increments `writer_generation` across the majority and hydrates the last committed state. Any competing Writer holding an older generation fails its next commit with `:stale_writer`.
3. **Handle restart semantics** on the promoted Writer:
   - Call `OdgnEcsEngine.Tables.take_waiting(world)` once to collect and abandon any Waiting inputs that were in flight when the previous Writer stopped.
   - Durable timers, Host collections, System schedules, and Step receipts survive intact.
   - Clients whose Step lost its acknowledgement before failover can safely retry with the same Idempotency key; the promoted Writer returns the stored Step receipt without re-running application code.
4. **Update Placement** in `OdgnEcs.Router`:
   ```elixir
   {:ok, router} = OdgnEcs.Router.place(router, world_id, {NewWriter, node_b}, replace: true)
   ```

### Partition recovery (rejoining a minority Replica)

When a partitioned node reconnects (`Node.connect/1`), Mnesia emits `{:inconsistent_database, :running_partitioned_network, node}` and keeps the former minority node out of `active_replicas` — the isolated former Writer still fails with `:no_majority` and cannot overwrite the majority.

To rejoin the minority node cleanly as a Replica (keeping Mnesia lifecycle under Host control per ADR 0007):

```elixir
# On the rejoining minority node (node_a):
# 1. Stop and close any old local Writer on the table.
:ok = OdgnEcs.close(old_world)

# 2. Record the surviving majority nodes as masters (refuses if any local Writer is still open):
:ok = OdgnEcs.Mnesia.prepare_resync(:world_alpha, [node_b, node_c])

# 3. Restart Mnesia (or the BEAM node) under Host control:
:stopped = :mnesia.stop()
:ok = :mnesia.start()

# 4. Wait for reload from the majority, confirm quorum, and clear the one-shot master override:
{:ok, status} = OdgnEcs.Mnesia.complete_resync(:world_alpha)
```

If `complete_resync/2` is called before Mnesia has rejoined the majority, it returns `{:error, %OdgnEcs.Error{kind: :no_majority}}` and leaves `master_nodes` intact so the Host can retry after restarting Mnesia.

### Restoring an older backup after a newer Writer served

`OdgnEcs.Mnesia.delete_world/2` is restricted to single-node tables and refuses replicated tables because deleting `{world_id, :meta}` erases the high-water `writer_generation` floor and would allow a restored backup (for example generation `4`) or a concurrent Writer to reuse a generation (`5`) already held by another Writer.

Follow this recovery procedure ([ADR 0004](../../../docs/adr/0004-separate-worlds-from-storage-backends.md#restoring-an-older-backup)):

1. **Retire prior Writers and preserve the generation floor** on the majority side:
   ```elixir
   {:ok, retired_gen} = OdgnEcs.Mnesia.retire_world(world_id, table: :world_alpha)
   # If an independent ledger records a higher previously issued generation (e.g. 10),
   # pass it as :min_generation so retirement advances strictly past both values (-> 11):
   {:ok, retired_gen} = OdgnEcs.Mnesia.retire_world(world_id, table: :world_alpha, min_generation: 10)
   ```
   `retire_world/2` fails if `world_id` does not exist in `table`. Otherwise it atomically advances `writer_generation` to `max(persisted_gen, min_generation || 0) + 1`, clears all World state rows, and marks `{world_id, :meta}` as retired. Any active or reconnecting prior Writer immediately fails with `:stale_writer`, and ordinary `OdgnEcs.open/1` calls on the retired World fail with `:authority_required` until the World is restored.
2. **Reconcile external effects before resuming writes.** Only Step receipts present inside the backup survive a Restore; any Step committed *after* the backup has no receipt in the restored World. If a post-backup Step charged a payment provider, emitted a webhook, or updated an external system, reconcile or void those external effects (using an independent durable transaction ledger where needed) before retrying affected inputs.
3. **Restore with a strictly fresh Writer generation** (`> retired_gen`):
   ```elixir
   {:ok, dest} = OdgnEcs.open(backend: OdgnEcs.Mnesia, table: :world_alpha)
   {:ok, restored, %{writer_generation: fresh_gen}} =
     OdgnEcs.restore(backup_snapshot, dest, writer_generation: retired_gen + 1)
   ```
   Supplying any generation `<= retired_gen` fails atomically with `:authority_required`. A successful Restore clears the retired marker and establishes fresh authority.
4. **Update Placement** in `OdgnEcs.Router` and resume serving.

### Runnable replicated failover example

Run the 3-node replicated cluster, partition, failover, and recovery example from `impl/elixir/odgn_ecs`:

```sh
mix run examples/mnesia_replicated_failover.exs
```

## Helpers and SQLite interchange

`OdgnEcs.Mnesia` provides Host helpers without wrapping `:mnesia.create_schema/1`, `:mnesia.start/0`, or `:mnesia.stop/0`:

- `OdgnEcs.Mnesia.ensure_tables/0,1` (`:table`, `:storage`, `:replicas`, `:majority`, `:timeout`)
- `OdgnEcs.Mnesia.quorum_status/0,1`
- `OdgnEcs.Mnesia.check_authority/1,2` (`:verify_generation`)
- `OdgnEcs.Mnesia.world_exists?/1,2`
- `OdgnEcs.Mnesia.list_worlds/0,1`
- `OdgnEcs.Mnesia.retire_world/1,2` (`:table`, `:timeout`, `:min_generation`) — fences prior Writers, marks the World retired against `open/1`, and clears state while preserving the `writer_generation` floor for `Restore`
- `OdgnEcs.Mnesia.delete_world/1,2` (single-node tables only; refuses replicated tables, active local Writers, or tables with no local copy on `node()`)
- `OdgnEcs.Mnesia.prepare_resync/2,3` and `OdgnEcs.Mnesia.complete_resync/1,2`
- `OdgnEcs.Mnesia.writer_generation/1`

Worlds move losslessly between Mnesia, memory, and optional SQLite World files (`odgn_ecs_sqlite`) via `OdgnEcs.snapshot/2`, `OdgnEcs.restore/3` (requiring a fresh `:writer_generation`), and `OdgnEcs.fork/3`.

## Shutdown

Close open Worlds before stopping Mnesia so no in-flight transaction is interrupted:

```elixir
:ok = OdgnEcs.close(world)
:stopped = :mnesia.stop()
```

## Isolated test storage

Because Mnesia uses one `:dir` per BEAM node, configure a unique temporary directory in `test/test_helper.exs` and clean it up in `ExUnit.after_suite/1`:

```elixir
Mix.ensure_application!(:mnesia)

token = :crypto.strong_rand_bytes(12) |> Base.url_encode64(padding: false)
mnesia_dir = Path.join(System.tmp_dir!(), "my_app_mnesia_#{token}")
:ok = File.mkdir(mnesia_dir)
_ = :mnesia.stop()
Application.put_env(:mnesia, :dir, String.to_charlist(mnesia_dir))
:ok = :mnesia.create_schema([node()])
:ok = :mnesia.start()
:ok = OdgnEcs.Mnesia.ensure_tables()

ExUnit.after_suite(fn _ ->
  _ = :mnesia.stop()
  File.rm_rf!(mnesia_dir)
end)
```

Give each test a fresh generated World ID (or delete it on teardown), and mark any test that stops and restarts Mnesia as `async: false`.

## Runnable example

Run the self-contained single-node persistence and restart example from `impl/elixir/odgn_ecs`:

```sh
mix run examples/mnesia_single_node.exs
```

Pass an optional directory path as the first argument to inspect the Mnesia files on disk afterward; without an argument the script uses and cleans up a temporary directory.
