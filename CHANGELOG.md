# Changelog

## 0.5.0 (2026-12-21)

All six libraries share v0.5.0. The adapters pair `@northtalk/ts` 0.20.0 with Elixir `north_talk` 0.7.0, and World files use storage format 2.

### Added

- **talk:** Apply compatible Script replacements and EDL edits together while preserving pending Requests, queued answers and timer deadlines.

## 0.4.0 (2026-12-18)

All six libraries share v0.4.0. The adapters pair `@northtalk/ts` 0.19.0 with Elixir `north_talk` at `4c4d32e0f3416ca8902a517ab6458123061ec41f` (reactor 0.43.0), and World files stay at storage format 2.

### Breaking

- **edl:** Compose EDL without a World using `composeEDL` or `OdgnEdl.compose/2`. Inspect the origins of Component blocks and properties and pass the same result to Build or Migration.
  
  Replace repeated Entity declarations with a single declaration and explicit `override name { ... }` blocks. Give each Atom and named Entity a distinct non-empty name, declare every base Atom and consolidate repeated Component blocks and property assignments. Fix paths through null or numeric steps into maps. Source checks now precede the already-built check and pending writes. Failed source validation spends no Entity IDs. TypeScript preserves blank lines and `#` inside quoted strings.
- **store:** Keep automatic Entity IDs increasing until the Store closes. A live Script Group can now give a fresh Handle to an Entity created after deletion or rollback. Hosts that relied on reusing the highest ID should use the ID returned by creation. Reopening starts from the largest surviving ID and requires no World file upgrade.
  
  Failed Builds and dry-run Migrations also consume IDs. A retry can assign different IDs, so look up named Entities by Definition name after the Build or Migration succeeds.
  
  Backend authors should use `entityAllocation(largestLiveId, insert)` from `@odgn/ecs/experimental/store` once per open TypeScript backend. It supplies `createEntity` and `insertEntity`, replacing `ensureEntity` and keeping the counter outside rollback. Elixir backends now implement `largest_entity_id/1` and `insert_entity/2` in place of `create/1` and `ensure_entity/2`. Both Stores report `invalid_value` when IDs run out.
  
  The exported SQLite `Database` interface no longer has `addEntity()`. Use the Store’s `createEntity` so allocation and Handle tracking stay in sync.

### Added

- **talk:** Add versioned adapter checkpoints (`save`, `restoreEcsTalk`/`OdgnEcsTalk.restore/3`), Pending call settlement (`settle`), and Store Entity ID allocation floor (`advanceEntityIdFloor`/`OdgnEcs.Store.advance_entity_id_floor/2`) across TypeScript and Elixir.
- **talk:** Export `@odgn/ecs-talk/lean` importing exclusively from `@northtalk/ts/lean` with zero NorthTalk stdlib registration side effects, verify both `@odgn/ecs-talk` entry points in browser bundles, and document NorthTalk compatibility and browser entry points.
- **edl:** Preview EDL edits against a running World with `@odgn/ecs/reload` or `OdgnEcs.Reload`. Inspect proposed changes and conflicts with play without writing to the World or spending Entity IDs.
- **edl:** Apply approved EDL edits to a running World in TypeScript and Elixir. Reload preserves independent changes made in play and rejects stale previews. Hosts using custom adapters now need to expose a code revision through `reloadRevision` or `reload_revision/1` for Preflight to succeed.
- **talk:** Add `worldAccess` (`full`, `read-only`, `none`), `loadScript`, `broadcast`, `deliverService`, `deliverScript`, `deliverTo`, `deliverBatch`, and `onReport` to both NorthTalk adapters.
- **talk:** Inspect loaded Scripts and Active Runs through the TypeScript and Elixir NorthTalk adapters. See the actual Receiver of a nested send, including Runs that suspended before inspection began, and identify Service Scripts by name.
- **store:** Inspect the current Change set without consuming it and read System schedules without arming them. See stored engine World time and TypeScript Frame time separately.
  
  Experimental Store backends must implement `peekChanges` in TypeScript or `peek_changes/1` in Elixir. Return the same ordered notes as a take and leave them intact.
- **store:** Follow incoming and outgoing References with `inspectReferences` in TypeScript and `OdgnEcs.Inspect.references` in Elixir. Each result identifies both Entities, the Component property and its deletion rule. TypeScript World reads also flag pending writes and targets marked for deletion.
- **store:** Add explicit Host-controlled multi-node placement and routing (`OdgnEcs.Router`), local-copy diagnostics and crash-safe `:mnesia.sync_log/0` durability on `OdgnEcs.Mnesia`, repeatable OTP `:peer` multi-node tests, and a runnable two-World/two-Writer example.
- **store:** Add replicated Mnesia table support (`replicas:` with mandatory `majority: true` and `:mnesia.sync_transaction/1`), distinct `:no_majority` and `:stale_writer` error kinds, explicit failover and partition-recovery helpers (`quorum_status/1`, `check_authority/2`, `retire_world/2`, `prepare_resync/3`, `complete_resync/2`, `min_generation:`), 3-node partition/failover/older-backup tests, ADR 0009, and a runnable failover example.
- **store:** Add single-node Mnesia persistence (`OdgnEcs.Mnesia`) to `odgn_ecs` with Host-controlled setup, disk-backed default and RAM-only opt-in, World ID isolation, single-Writer enforcement, dirty-tracked retry-safe commits, and SQLite interchange.
- **store:** Record committed Component changes in TypeScript and Elixir without consuming the Store's Change set. Limit history by record count and payload bytes, and opt in to previous values.
- **store:** Record System executions, elapsed time and optional matched Entity identities alongside committed changes. Track callback outcomes separately from transaction commits and rollbacks.
- **talk:** Bump NorthTalk to 0.19.0 (`reactor-v0.43.0`) and add shared Run budgets (`withBudget`/`with_budget`, `deliverBatch`/`deliver_batch` `budget`), structured fault propagation with unconditional stop latching, and preempted Segment unwind ordering across TypeScript and Elixir.
- **store:** Hosts can now inspect Component Definitions, query Entity identities and read an Entity's Components, Definition name and Lineage through `@odgn/ecs/inspect` and `OdgnEcs.Inspect`. Reads leave the Store's Change set and pending TypeScript writes untouched.

### Fixed

- **store:** Refuse to snapshot a SQLite World whose custom table is named like a JavaScript built-in, such as `constructor`, unless the Host maps or ignores it explicitly, instead of silently leaving its rows out.
- **engine:** Discard queued Deliveries, suspended Runs, and descendant Script work admitted by a rolled-back Step without disturbing previously committed Waiting inputs on the same Receiver.
- **store:** Apply pending World component writes, additions, and removals to query selection, ordering, offset, and limit before flush.
- **repo:** Stop the packer and the release rehearsal from deleting their output directory: they now refuse, before changing anything, a directory holding anything but an earlier run's artifacts for this version, the checkout or a folder around it, and replace only those artifacts on a rerun.
- **store:** Capturing a SQLite World with no recorded System runs now works in query-only mode and leaves the source schema unchanged.
- **engine:** Report a Script's fractional deadline, such as after `wait 0.5 ms`, as the next whole millisecond of World time, so a Host that advances to `nextDeadline()` / `next_deadline/1` resumes the Script there instead of being handed the same millisecond again.
- **store:** Keep pending component removals intact when reading a World through the TypeScript SQLite query helpers.

## 0.3.0 (2026-12-17)

All six libraries share v0.3.0. Read the [storage migration guide](docs/storage-migration.md) and back up World files before opening them. The core defaults to private memory. SQLite and NorthTalk are independent options. The adapters pair `@northtalk/ts` 0.17.0 with Elixir `north_talk` 0.4.0 at `f72b44b7961784d4b4867d463a06ea22f8e6175e` (reactor 0.41.0).

### Breaking

- **engine:** Use `@odgn/ecs` or `odgn_ecs` for the store, EDL and engine. Remove the separate engine and Elixir EDL dependencies. Import the TypeScript engine from `@odgn/ecs/engine`. Elixir keeps the `OdgnEdl` and `OdgnEcsEngine` module names. Host Steps, Systems and timers can run without NorthTalk. For Script timers, use `timerCapability`, `timerArgs` and `scheduleScriptTimer` from `@odgn/ecs-talk` or `OdgnEcsTalk.Timers` in Elixir.
- **store:** Upgrade World files to storage format 2 (`PRAGMA user_version = 2`) in both TypeScript and Elixir, adding persistent World IDs (`worldId` / `OdgnEcs.world_id/1`) and coordinating the format 2 tables for World identity (`ecs_world_meta`), typed Host collections (`ecs_host_collections`, `ecs_host_items_string`, `ecs_host_items_int`) and Step receipts (`ecs_engine_receipts`). Existing format 1 files (marked or unmarked) upgrade atomically in place while preserving Host tables and generating distinct World IDs per independent upgrade.

  Breaking change: a release that writes format 2 cannot be rolled back or opened by older releases that only read format 1 (they refuse format 2 files with `newer_format`). Hosts must back up format 1 World files before opening them for upgrade (use `storageFormat(db)` or `OdgnEcs.storage_format/1` to check for `status: older`).
- **store:** Implement a pure in-memory Store backend (`memoryBackend` in TypeScript, `OdgnEcs.Memory` in Elixir) and make a fresh private in-memory World the default when opening without a path or explicit backend. Explicit SQLite opens (including `:memory:` and file paths) continue to select SQLite, unavailable backends fail clearly without falling back to memory, and all shared store, EDL, and Step corpus suites now run against both memory and SQLite in both languages.

  Replace connection fields and raw SQL filters with the helpers from the optional SQLite packages. Register the TypeScript backend before opening by path.
- **store:** Move SQLite drivers, raw SQL APIs, connection access, and SQLite file helpers out of `@odgn/ecs` and `odgn_ecs` into optional `@odgn/ecs-sqlite` and `odgn_ecs_sqlite` packages, leaving the core libraries free of SQLite dependencies for in-memory Worlds across Bun, Node.js, browsers, Web Workers, and Elixir. In TypeScript, `s.uuid()` column defaults now generate UUIDv4 values via `crypto.randomUUID()` instead of Bun-only UUIDv7 (`Bun.randomUUIDv7()`).
- **talk:** Update NorthTalk to 0.17.0 (`reactor-v0.41.0`) and join `timer` (`schedule`, `cancel`) and `world.show` into the shared Store-backed Segment coordinator in both TypeScript and Elixir adapters, so timer and transactional `show` effects roll back with a failed Segment (even when called alone) while preserving earlier Step work.

  Replace `ask clock to now` with `ask clock for now` in existing Scripts.
- **store:** Implement the experimental backend contract using `StoreBackend` from `@odgn/ecs/experimental/store` or the `OdgnEcs.Store` behaviour.

  - **Elixir:** Replace `world.conn` and matches on `%OdgnEcs{conn: conn}` with `OdgnEcs.SQLite.conn!(world)`. Opening without a path defaults to `OdgnEcs.Memory`. `OdgnEcs.entities/1` lists every Entity.
  - **Elixir:** `OdgnEcs.Component.encode/2` is now `check/2`, which returns ECS values (booleans, JSON terms) rather than SQLite-encoded ones. The SQL helpers that were in `OdgnEcs.Component` (`table/1`, `create_sql`, `change_sql`, `index_sql`, `cascade_sql`, `query_value`, `decode` and the rest) are now private to `OdgnEcs.SQLite`.
  - **TypeScript:** Pass a backend to `openStore` or use `openSqliteStore(db)` from `@odgn/ecs-sqlite`. Use `sqliteDb(store)` or `sqliteDb(world)` to access the underlying SQLite connection.

### Added

- **talk:** Disable Fuel Slices in both NorthTalk adapters while retaining per-Run limits, prevent an existing Script Group from seeing a replacement entity on ID reuse (even within an open Step), and run the adapter Step corpus against both SQLite and portable Store backends.
- **examples:** Play Afterglow in the arcade example. Break through rotating shields in classic mode or hunt linked fortresses and dodge fighter squadrons in Sector Patrol. Run `bun run bench:stores` to compare the same battles on the memory and SQLite stores.
- **examples:** Fight Hive drones in Afterglow and shoot tumbling castle shards in Sector Patrol. The Hive now launches up to 20 drones and keeps one active mine, down from four, in regular play and practice. Press **W** on the title screen to practise. Compare the memory and SQLite storage backends with `bun run bench:stores --swarm 100` or `bun run bench:stores --debris`.
- **edl:** Move EDL history (Lineage, Script owners, deleted Definition names, saved EDL values and the EDL hash) behind the experimental Store backend contract (`StoreBackend.edl` in TypeScript and `edl_*` callbacks on `OdgnEcs.Store` in Elixir), passing structured ECS values across the contract while keeping `edl_definition` as an ordinary Component and preserving EDL history during format upgrades.

  - Remember deleted Definition names independently of live entities, so reusing a deleted entity's ID never lets a Migration claim or update an unrelated entity.
  - Clear stale entity Lineage, Script ownership and saved EDL values on ID reuse, and exclude deleted entities from live lookups.
  - Support renaming (`entity b was a`) and pruning deleted Definition names safely, rechecking live ownership before each `prune` callback.
  - Fail a bare `$name` Reference to a deleted entity with `unknown_reference`, while still resolving `$name.component.property` paths from the EDL source.
  - List Script owners in deterministic EDL declaration order (current atoms, then current entities, then surviving unmentioned entity owners in their previous relative order) in both languages.
- **engine:** Move engine state (World time, timers and Waiting inputs) behind the Store backend contract in both TypeScript and Elixir, recheck due timers before firing during `advance`, and enforce ADR 0006 commit/stop semantics.
- **store:** Recognise unmarked format 1 Worlds and reject newer files before writing. Inspect files with `storageFormat(db)` or `OdgnEcs.storage_format/1`.
- **store:** Add transactional Host collections (`defineCollection`/`define_collection`, `hostCollections`/`host_collections`, `hostGet`/`host_get`, `hostPut`/`host_put`, `hostDelete`/`host_delete`, `hostScan`/`host_scan`, `hostCount`/`host_count`) across memory and SQLite backends with typed `string` (UTF-8 byte order) and safe `int` keys, JSON-compatible values distinguishing stored `null` from missing keys, and full transaction/savepoint rollback.
- **engine:** Deduplicate retried Steps using transactional Step receipts (`idempotencyKey`/`idempotency_key`, optional JSON-compatible `receiptResult`/`receipt_result`, `getReceipt`/`get_receipt`, `listReceipts`/`list_receipts`, and `pruneReceipts`/`prune_receipts`) across memory and SQLite backends.
- **store:** Move TypeScript World extensions (pending proxy rollback, Frame loop clock and atomic Frames, Events matching, and JSON import) behind the Store contract via internal transaction lifecycle hooks.
- **store:** Add lossless World transfer (`snapshotWorld` / `OdgnEcs.snapshot/2`), Restore (`restoreWorld` / `OdgnEcs.restore/3`), and isolated Fork (`forkWorld` / `OdgnEcs.fork/3`) across memory and SQLite backends, preserving entity IDs, components, References, EDL history, clocks, schedules, timers, Host collections, and receipts while requiring fresh Writer authority on Restore and explicit mappings for custom SQLite tables.

### Fixed

- **store:** Restore and Fork now refuse destinations with non-zero clocks, EDL history, custom SQL tables or unknown metadata. Fork rechecks the destination after Host transformations. Experimental storage backends must report which categories of state are present.
- **store:** Rolling back a transaction opened by a savepoint no longer skips the next due TypeScript FrameSystem. Rollback also restores the Change set discard interval and the schedules of Frame loops created during the transaction.

  The Store now releases its references to Frame loops when the enclosing transaction ends, so discarded loops can be garbage collected.
- **talk:** Keep a live Script Group from following a deleted Entity's ID to its replacement. Both adapters pause work until rollback or commit. NorthTalk 0.17.0 for TypeScript and 0.4.0 for Elixir let surviving Scripts read Nothing through retired Handles while rejecting new sends. The engine schedules a follow-up Step for cancelled Waiting inputs.
- **store:** Fill nulls with the default when a redefinition makes a property required and changes uniqueness or case sensitivity. Return `incompatible_change` if the filled values clash, even when the property was already unique.
- **store:** Restore the Store's Component Definitions when a transaction or savepoint rolls back, in both TypeScript and Elixir. After `rollback` or `rollbackTo` / `rollback_to`, Store lookups match the World's definitions as they were before the transaction or savepoint, including for released inner savepoints undone by an outer rollback. In Elixir, `OdgnEcs.rollback/1` and `OdgnEcs.rollback_to/2` keep returning `:ok`, copies of the same open World share a definition cache, and `OdgnEcs.definitions/1` returns the current definitions by name (`world.components` remains a compatibility snapshot).

### Performance

- **store:** Speed up writes, transactions, savepoints and entity deletion in the TypeScript memory backend by recording only the changes needed for rollback.

## 0.1.0 (2026-12-14)

The first release of the libraries on their own, extracted from Hero World ([the plan](docs/plans/ecs-extraction.md)), all seven at one version:

| Library | From |
| --- | --- |
| `@odgn/ecs`, `@odgn/ecs-talk`, `@odgn/ecs-engine` | npm |
| `odgn_ecs`, `odgn_edl` | Hex |
| `odgn_ecs_talk`, `odgn_ecs_engine` | the `v0.1.0` tag, `impl/elixir/<app>` ([impl/elixir/README.md](impl/elixir/README.md)) |

- **NorthTalk:** pairs with `@northtalk/ts` 0.7.0 and `north_talk` at `5bae9a9938925d7609476726b4cc8b5acd33277e`, the commit that release was published from.
- **Storage format 1:** the unversioned layout in [spec/storage.md](spec/storage.md) ([ADR 0002](docs/adr/0002-the-storage-format-is-versioned-apart-from-the-packages.md)). Worlds written by Hero World's copies of these libraries open as they are. A World the TypeScript copy wrote stores every Reference optional, so open it with them declared optional.

Changed since Hero World's copies:

### Added

- **store:** Declare a required Reference in TypeScript with `s.entityId().required()`, as `odgn_ecs` does with `optional: false`. A plain `s.entityId()` stays optional. Before, TypeScript stored every Reference as optional, so Elixir refused to open its World when it declared the same column required.

### Fixed

- **edl:** A refused rename (`entity b was a` while the EDL still defines `a`) throws an `EDLError` with code `EDL_INVALID_RENAME`, and building a World already built throws one with code `EDL_ALREADY_BUILT`, matching Elixir's `:invalid_rename` and `:already_built`. Before, the rename threw a plain `Error`, and the second Build used the generic `EDL_ERROR`.
- **edl:** TypeScript resolves every Reference in a list or map that a path such as `$b.shape.x` leads to, as Elixir does. A path can no longer step into a Reference as if it were a map: `$b.shape.x.path`, where `x` is `$c`, is a missing property.
- **edl:** TypeScript reads only a bare `$name` as a Reference, as Elixir does. A quoted string that starts with `$`, such as `"$5 off"` or `"$name"`, is now text in every column, list and map. Before, TypeScript resolved it as a Reference, or failed when no entity had that name. `parseEDL` returns an `EDLReference` for each Reference, and `serializeEntity` quotes every string.
- **edl:** A TypeScript Build or Migration is all or nothing, as Elixir's is. If it fails, or is a dry run, the World is left as it was: no entities it made, no Definition names, saved values, Lineage or hash, and no `def` components. Before, a failed Build could leave empty entities behind, or count the World as built, and a value the store refused stayed pending, so the next Migration failed too. A dry run now makes the whole Migration, `prune` included, then rolls it back, so its plan or error is the real Migration's. Writes the World holds pending are now flushed before a Migration starts. An open Change Scope's writes stay pending, and proxies taken before the Migration keep working.
- **edl:** A Migration compares the value EDL last saved for a component with the World's as JSON values, not text. A World built in one language and migrated in the other no longer keeps a component whose float holds a whole number as if play had changed it: TypeScript saves `2`, Elixir `2.0`.
