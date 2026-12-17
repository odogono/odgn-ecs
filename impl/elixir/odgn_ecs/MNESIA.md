# Mnesia storage (`OdgnEcs.Mnesia`)

`odgn_ecs` includes a single-node Mnesia storage backend (`OdgnEcs.Mnesia`) so an Elixir Host can persist Worlds with Erlang/OTP alone ([ADR 0004](../../../docs/adr/0004-separate-worlds-from-storage-backends.md), [ADR 0007](../../../docs/adr/0007-mnesia-stages-in-memory-and-persists-dirty-records.md)).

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
- **Single Writer:** `OdgnEcs.Application` supervises a local lock server (`OdgnEcs.Mnesia.WriterLock`, independent of Mnesia) so only one Writer can open a given `{table, world_id}` at a time. A second concurrent open fails with `:mnesia`. Calling `OdgnEcs.close/1` (even from another process handed the World handle) or exiting the owning process releases the Writer lock automatically.
- **Writer generation:** each World persists a layout format marker and a `writer_generation` (starting at `1`, incrementing on reopen, and checked atomically inside every `:mnesia.transaction/1` commit). Read the active generation with `OdgnEcs.Mnesia.writer_generation/1`.
- **Retries and rollbacks:** mutations are staged in an ETS working copy and flushed as dirty granular records inside `:mnesia.transaction/1` on commit, so Mnesia transaction restarts never re-run Steps, Systems, Scripts, or Host callbacks ([ADR 0006](../../../docs/adr/0006-retry-storage-without-repeating-a-step.md)). If a commit aborts, the working copy reverts to the last committed snapshot and `OdgnEcsEngine` marks itself stopped.
- **Restart behaviour:** committed Entities, Components, Definitions, EDL history, World time, System schedules, timers (surviving timers retain their IDs, and newly scheduled timers advance monotonically within an open session), Host collections, Step receipts, and Waiting inputs survive disk-backed restarts. Uncommitted transactions and temporary Change sets are discarded; Waiting inputs are reported abandoned once by `OdgnEcsEngine.Tables.take_waiting/1`.

## Helpers and SQLite interchange

`OdgnEcs.Mnesia` provides five Host helpers without wrapping `:mnesia.create_schema/1` or `:mnesia.start/0`:

- `OdgnEcs.Mnesia.ensure_tables/0,1` (`:table`, `:storage`, `:timeout`)
- `OdgnEcs.Mnesia.world_exists?/1,2`
- `OdgnEcs.Mnesia.list_worlds/0,1`
- `OdgnEcs.Mnesia.delete_world/1,2` (refuses while a Writer is active)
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
