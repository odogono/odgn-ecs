# odgn_ecs

An entity-component store in Elixir with private memory, single-node and replicated Mnesia, and optional SQLite. Mix builds and tests it without Bun, and it depends on neither Phoenix nor Mua ([Hero World ADR 0009](https://github.com/odogono/hero-world/blob/11d23159c8c2eb1efe4df7e713d2192ec3879844/docs/adr/0009-mua-runs-entirely-on-elixir-with-edl-and-northtalk.md)). The package includes [`OdgnEdl`](EDL.md) for building and migrating Worlds, [`OdgnEcsEngine`](ENGINE.md) for Steps, Systems and timers, and [`OdgnEcs.Mnesia`](MNESIA.md) for OTP-only persistence and replication. Only Script Deliveries need the separate `odgn_ecs_talk` adapter.

```sh
mix deps.get
mix test
```

```elixir
{:ok, world} = OdgnEcs.open()
{:ok, world} = OdgnEcs.define(world, %OdgnEcs.Component{name: "stats", columns: [%OdgnEcs.Column{name: "hp", type: :int}]})
{:ok, eid} = OdgnEcs.create(world)
:ok = OdgnEcs.put(world, eid, "stats", %{"hp" => 10})
[^eid] = OdgnEcs.query(world, where: [{"stats", "hp", 10}])
[{^eid, %{"stats" => %{"hp" => 10}}}] = OdgnEcs.select(world, ["stats"], where: [{"stats", "hp", :<, 20}])
```

`OdgnEcs.open()` uses `OdgnEcs.Memory`, a pure in-memory backend with a separate ETS table for each World. Closing the World or exiting the process that opened it discards its state. Passing `":memory:"` instead selects a temporary SQLite database and requires `odgn_ecs_sqlite`.

To persist a World on one node or replicate it across nodes, see the [Mnesia setup guide](MNESIA.md) and open the World with `OdgnEcs.open(backend: OdgnEcs.Mnesia)`.

## Read-only inspection

Through the active Writer, use `OdgnEcs.Inspect.definitions/2` for Component Definitions, `entities/2` for a page of matching identities and `entity/2` for detached data. Lists take `:offset` and `:limit` (defaults 0 and 100). Reads during execution, a transaction or a savepoint return `{:error, :busy}`. This check takes precedence over Mnesia Writer authority and argument validation. An absent Entity gives `{:ok, nil}`.

Keep the process that opened the World alive. Losing its ETS tables makes inspection return `{:error, :unavailable}`. Reopen the World to start tracking lifetimes again. A killed System Task stops counting as busy, though any transaction it left open still needs to be ended.

Use the qualified module name or alias it as `Inspection` to keep Elixir's `Inspect` protocol in scope.

```elixir
alias OdgnEcs.Inspect, as: Inspection

{:ok, [selected | _]} = Inspection.entities(world, with: ["stats"], limit: 20)
{:ok, entity} = Inspection.entity(world, selected.id)
if entity && entity.lifetime == selected.lifetime, do: IO.inspect(entity.components)
```

The opaque lifetime identifier distinguishes successive Entities under one ID within an open Store. The result also includes `definition_name` and `lineage`.

Use `Inspection.references/4` to follow declared `eid` properties one hop at a time. Each entry includes `holder` and `target` identities, `component`, `property` and `on_delete`. Results sort by Component name, property name and holder ID before pagination.

```elixir
{:ok, incoming} = Inspection.references(world, room_id, :incoming, limit: 20)
{:ok, outgoing} = Inspection.references(world, occupant_id, :outgoing)
```

Read the current Change set and clocks and inspect the schedules of the Systems you supply.

```elixir
{:ok, changes} = Inspection.changes(world, limit: 20)
{:ok, %{engine_world_time_ms: ms}} = Inspection.clocks(world)
{:ok, schedules} = Inspection.schedules(world, systems, :caller, limit: 20)
```

`changes/2` pages through the next `OdgnEcs.take_changes/1` in Entity ID then Component name order without consuming it. Each entry has `id`, `lifetime`, `component`, `kind` and `data`. A removal has nil data and identifies the original Entity even after ID reuse. An addition or change identifies the Entity holding the resulting Component.

`clocks/1` reads stored engine World time. The engine's in-memory time can differ after a failed Step. For `schedules/4`, pass `:engine` for engine World milliseconds or `:caller` for direct Systems in your own units. The Store saves only names and times. Each entry in the supplied order has `name`, `every`, `time_source`, `recorded_at` and `next_due`. Arming sets a recorded time even before the first execution. Unseen Systems keep both times nil until armed or run.

### Recording committed changes

Attach through the Writer between executions. Each Recording starts empty and collects the net Component changes of each committed transaction or standalone write, independently of the Host's Change set. Attachment uses the same busy and authority checks as inspection.

```elixir
alias OdgnEcs.Recording

{:ok, history} = Inspection.start_recording(world, max_records: 50, max_bytes: 65_536, previous: true)
try do
  # Run the Host's usual writes or Steps here.
  page = Recording.read(history, after: 0, limit: 10)
  IO.inspect(page.records)
  :ok = Recording.detach(history)
  cursor = if page.records == [], do: 0, else: List.last(page.records).sequence
  IO.inspect(Recording.read(history, after: cursor))
after
  Recording.dispose(history)
end
```

The defaults are 1,000 records, 1,048,576 payload bytes and `previous: false`. Each change carries a `sequence`, a `commit` number and the inspected change fields. Enable `:previous` to capture the original lifetime and data, or nil on addition. The byte limit covers UTF-8 JSON for retained Component data. Check `:omitted` for `:data` or `:previous` when a value did not fit. Zero bytes keeps summaries with lifetimes.

Read up to 100 records by default. Pass the last record's `:sequence` as `:after` to continue. A cursor below `page.evicted` means records were lost. `page.latest` is the highest sequence issued and `page.bytes` counts retained payload across all pages.

Keep the attaching process alive and serialise access through the Writer. Its ETS table remains readable after manual detach, World closure or successful Restore or Fork into the World. A capture fault stops just that recorder with `status: :failed` and `error: :capture_failed`. The failed page retains a short `:error_kind` diagnostic such as `"ArithmeticError"`. Call `Recording.dispose/1` in the attaching process to release the history, or let that process exit.

### Recording System execution

Set `systems: true` to include System calls in the same sequence as changes. This example captures at most ten matched identities per call.

```elixir
{:ok, history} = Inspection.start_recording(world, systems: true, max_matched_ids: 10)
try do
  OdgnEcs.System.run(world, system, now, context)
after
  Recording.detach(history)
  IO.inspect(Recording.read(history).records)
  Recording.dispose(history)
end
```

Each `:system` entry gives its name, `:at`, `:time_source`, `:matched` count, `:transactional` flag and enclosing Step `:context` or nil. Direct calls use caller time. Within a Step, `context.at` uses World time and `context.attempt` distinguishes retries. By default `:systems` is false and `:max_matched_ids` is zero. A positive limit requires System recording. The `:matches` list holds Entity IDs and lifetimes in query order. Names and match lists share the byte budget with Component data. Check `:omitted` for missing names or incomplete lists.

Use the entry's `:sequence` to find later records with that `:execution`. The `:outcome` record gives `:duration_ms` and `:returned` or `:threw`. A System entered inside a transaction or savepoint also gets a `:transaction` record with `:committed`, `:rolled_back` or `:unknown`. After `:unknown`, a retry or rollback can append a later outcome for the same `:execution`. Use the highest `:sequence` for the latest outcome. A non-nil `:commit` links it to the net changes. Only the newest `:max_records` unresolved links are kept, and an outcome may refer to an evicted entry.

## How it works

- **Storage** defaults to private memory. Use `OdgnEcs.open(backend: OdgnEcs.Mnesia)` for OTP-only persistence, replication and explicit failover, and `OdgnEcs.Router` to route Worlds across OTP nodes ([`MNESIA.md`](MNESIA.md)), or add `odgn_ecs_sqlite` and use `OdgnEcs.open("world.db")` for portable SQLite World files. Whoever holds a World is its only writer, as Mua's World process is in [Hero World ADR 0015](https://github.com/odogono/hero-world/blob/11d23159c8c2eb1efe4df7e713d2192ec3879844/docs/adr/0015-the-world-process-drives-northtalk-and-commits-once-per-step.md).
- **The file names its format:** opening a writable SQLite World upgrades and marks the file with its storage format, `PRAGMA user_version = 2`, in the same transaction that makes its tables. A file from a newer format is a `:newer_format` error, and is left unchanged. `OdgnEcs.storage_format/1` reads a file's format without writing to it, so a Host can back the file up first ([storage](../../../spec/storage.md#the-format)).
- **No implicit transactions:** apart from opening, callers decide where changes commit, with `begin`, `commit`, `rollback`, `savepoint`, `release`, `rollback_to` and `in_savepoint`. Only savepoints nest. `begin` with a transaction or savepoint already open, or ending one that isn't open, is an `:invalid_transaction` error.
- **Change sets:** `take_changes/1` returns the components added, changed or removed since it was last called, with their data, and starts a new set. Called after a commit, it gives that transaction's change set. On SQLite, temporary triggers on the connection record changes, so cascades are included and rolled-back changes are not, and nothing is added to the World file. There is no persistent change log.
- **On SQLite, one table per component:** each component has one typed column per property, so SQL enforces types and `unique` columns.
- **Values are checked when they are put:** properties left out take their defaults, and unknown properties, wrong types and missing required values are errors. Putting a component replaces it whole. `put_many/3` puts one component on many entities, many rows to a statement, all or nothing.
- **Queries:** `query/2` finds entities by components (`with`), conditions (`where`, with `==`, `!=`, `<`, `<=`, `>`, `>=` and `in`), `eids`, `order_by` and `limit`. Values of different kinds never match: `1`, `true` and `"1"` are all unequal and have no order. `select/3` takes the same options and reads the named components' data with each result, so callers needn't `get` each entity in turn. The operators are a closed set: a query that needs more is a sign the store is missing something.
- **References and chosen columns are indexed:** an `:eid` column, which holds another entity, always has an index, as does a column with `index: true`. Defining a component makes sure its indexes exist, so an existing World gains them when it next starts.
- **Text can compare ignoring case:** a column with `case_insensitive: true` matches and clashes (for `unique`) ignoring ASCII case.
- **References are kept whole:** an `:eid` column acts as a foreign key, so it can only hold an entity that exists. Its `on_delete` says what deleting that entity does: `:restrict` (the default) refuses with a `:referenced` error naming what refers to it, `:nullify` empties the column, and `:cascade` deletes the holding entity too. A table made before References had keys is rebuilt with them when its component is next defined, unless it holds a Reference to a missing entity, which is a `:dangling_reference` error.
- **Systems run when the caller says:** an `OdgnEcs.System` is a name, an interval, a query and a run function ([Hero World ADR 0018](https://github.com/odogono/hero-world/blob/11d23159c8c2eb1efe4df7e713d2192ec3879844/docs/adr/0018-odgn-ecs-is-a-store-with-systems-and-the-step-lives-above-it.md)). The store keeps no clock: the caller passes the time to `System.arm/3` when the World starts, asks which are `due/3`, and runs each with `run/4` inside its own transaction. When each last ran is kept in the World, so Systems pause while it is down.
- **The conformance suite** in [`corpus/`](../../../corpus) is shared with the TypeScript ECS ([Hero World ADR 0019](https://github.com/odogono/hero-world/blob/11d23159c8c2eb1efe4df7e713d2192ec3879844/docs/adr/0019-the-typescript-ecs-is-kept-at-parity-for-the-browser.md)); `test/conformance_test.exs` runs it.
- **Definitions are stored in the World:** a reopened World knows its components.
- **Component catalogues:** `OdgnEcs.Catalogue.export/1` (`export!/1`) writes a list of `%OdgnEcs.Component{}` definitions as canonical JSON (`OdgnEcs.Catalogue.version/0` is `1`), byte-identical to TypeScript's `exportCatalogue/1` ([rules](../../../spec/store.md#component-catalogue)). `OdgnEcs.Catalogue.parse/1` (`parse!/1`) reads and validates a catalogue file back into `%{version: 1, components: [%OdgnEcs.Component{}, ...]}`. Commit the file (for example `components.json`) and check it against a fresh export in your test suite so it stays in sync with Host code:

```elixir
test "committed component catalogue matches Host definitions" do
  assert File.read!("components.json") == OdgnEcs.Catalogue.export!(MyHost.components())
end
```

- **A changed definition is applied in place when the data can follow it:** defining a component again may add a column that is optional or has a default (existing rows get the default), remove a column, make a column optional, change a default, or flip `play_state` or `buildable` (a component a player may compose a new entity from). Changing `unique` or `case_insensitive` remakes the table, if its data allows. Changing a column's type, adding a unique column, or making one required with no default is an `:incompatible_change` error.
- **`open/2` with `exclusive: true`** keeps SQLite's lock from the first write until the connection closes, so no other process can write the World meanwhile.
