# Run EDL, the engine and NorthTalk through the Store

[Issue #25](https://github.com/odogono/odgn-ecs/issues/25) extended the experimental Store contract so the next backend could run the full library. This plan records the agreed design and the checks across the delivery PRs. It describes the target behaviour. The [specification](../../spec/README.md) and shared cases change with each implementation PR.

| Stage | Implementation | Current rules |
| --- | --- | --- |
| 1. Definition rollback | Merged [#42](https://github.com/odogono/odgn-ecs/pull/42) | [Store](../../spec/store.md) |
| 2. EDL history | Merged [#44](https://github.com/odogono/odgn-ecs/pull/44) | [EDL](../../spec/edl.md) |
| 3. Engine state | Merged [#45](https://github.com/odogono/odgn-ecs/pull/45) | [Engine](../../spec/engine.md) |
| 4. TypeScript World extensions | Merged [#46](https://github.com/odogono/odgn-ecs/pull/46) | [TypeScript API](../../impl/ts/ecs/docs/api.md) |
| 5a. Adapter portability | Merged [#47](https://github.com/odogono/odgn-ecs/pull/47) | [Engine](../../spec/engine.md) |
| 5b. Segment coordinator | Merged [#48](https://github.com/odogono/odgn-ecs/pull/48) | [Script execution](../../spec/engine.md#host-controlled-script-execution) |

> The design below records the work completed at `1a1a363`. For current behaviour, follow the rules linked above.

At `1a1a363`, the Store retained format 1 and the existing SQLite layout. [PR #50](https://github.com/odogono/odgn-ecs/pull/50) later introduced [format 2](../../spec/storage.md). Give EDL and the engine dedicated Store operations, grouped cleanly by concern (and with minimal primitive queries rather than one callback per filter) so future backends stay small and navigable. Their deletion, ordering and scheduling rules belong to the library. [Host collections](https://github.com/odogono/odgn-ecs/issues/29) later added separate storage for application data. Keep both NorthTalk adapters optional.

## 1. Restore Component Definitions on rollback

Fix [#38](https://github.com/odogono/odgn-ecs/issues/38) first. After rollback, every Store lookup must see the definitions at the start of the transaction or savepoint. Cover a new definition, a changed property, Change sets after a rolled-back redefinition and an inner release followed by outer rollback.

Keep Elixir's successful rollback result as `:ok`. Copies of the same open World share a definition cache (`:public` ETS table with `read_concurrency: true` owned by the open World and deleted on `close/1`, since NorthTalk callbacks run in Task processes and call `rollback_to/2`). Use `component/2` and `definitions/1` for current definitions. Retain `world.components` as a compatibility snapshot. In both languages, keep hot-path lookups in memory and refresh from `backend.definitions` only on `rollback` and `rollback_to` (cold path). Remove the gap in [the Store rules](../../spec/store.md#transactions) once both implementations pass the shared cases.

## 2. Move EDL history behind the Store

Keep `edl_definition` as a Component. Read and write Lineage, Script owners, deleted Definition names, saved values and the EDL hash through the Store. Pass structured values across the contract. SQLite owns the file encoding. Read the current transaction's records even after a successful Migration whose enclosing transaction rolls back.

Introduce the portable test wrapper backend here (wrapping SQLite and exposing only the portable contract) so PR 2 and every subsequent PR verify zero direct SQLite usage. In the SQLite backend, ensure EDL tables lazily once per writable connection (invalidated on rollback) instead of running DDL on every read, treat missing tables as empty on read-only connections and keep a transaction-aware cache (or bulk read) so adapter startup does not hit N+1 SQLite queries.

Exercise Build, Migration, dry runs and failing callbacks. In particular, preserve earlier pending TypeScript writes, open Change Scopes and existing proxies as [the EDL rules](../../spec/edl.md#builds-and-migrations-are-all-or-nothing) require.

- **Portable contract rule for deleted entities and ID reuse:** deleting an entity preserves its deleted Definition name through cascades and ID reuse, and ensures it has no live Lineage, Script owner or saved EDL values; a newly allocated entity starts with none even when an ID is reused. Keep SQLite's format 1 behaviour (leaving dead rows until reuse and clearing them atomically on allocation) internal to the SQLite backend—only running cleanup when the World actually has EDL entity records so non-EDL Worlds pay zero cost on `createEntity()`. Memory and Mnesia backends may delete those entity records immediately on `deleteEntity()`. Existing format 1 files can contain ambiguous records from past reuse.
- If play deleted `a`, migrating to `b was a` moves the historical name and reports both the rename and missing `b`. Pruning a deleted name forgets it. Check live ownership before calling the Host's prune callback, including after earlier callbacks that may have caused cascades.
- A bare `$a` requiring a missing entity's ID fails with `unknown_reference`. A path such as `$a.described.name` can still resolve against the EDL source.
- List Script owners in declaration order, Atoms first and then entities. Append surviving entity owners omitted from the current EDL in their previous relative order.

## 3. Move engine state behind the Store

Keep World time, System schedules, timers and Waiting inputs in the same transaction as the Step's other changes. The adapter encodes NorthTalk timer arguments. The Store schedules, replaces, cancels and removes timers, lists them with compact filter queries (by owner, Script or due time) and finds the next deadline. Replacement is atomic. Deleting an owner removes its timers. Waiting inputs support insertion, removal and taking all in insertion order. Ensure engine tables lazily once per writable backend instance rather than running DDL on every call.

At the start of `advance`, collect due timers in deadline order, oldest first at equal deadlines. Before each Delivery, check that the original scheduled timer still exists. If an earlier Step cancelled or replaced it, skip it even if the ID was reused. In SQLite format 1 (no `AUTOINCREMENT`), track a monotonic in-memory `nextTimerId` floor (seeded from `max(id)` on open) so replacement timers always receive a strictly higher ID even when rescheduled with the same `at`, `message` and `args`. Timers scheduled during this advance wait for the next one. Then process the adapter deadline and due Systems.

`advance` persists the supplied time before running due Steps. A failed Step with an explicit time rolls back its stored time. The running engine keeps the Host's latest clock reading so a subsequent Pump can proceed without turning the clock back. Use `discardChanges` / `discard_changes` instead of `takeChanges` when clearing pre-Step and rolled-back changes.

Follow [ADR 0006](../adr/0006-retry-storage-without-repeating-a-step.md) for storage retries, callback errors and recovery. In Elixir, record `{:stopped, reason}` in the engine's private ETS table on commit failure or post-answer continuation rollback so stale struct copies cannot run further Steps. Extend the portable test wrapper backend with controllable storage failures to force a retry and a failed commit. Count System, Script and Host callback executions and check committed state after recovery. Exercise a failed continuation that consumed a previous Step's waiting reply.

## 4. Move the TypeScript World extensions behind the Store

- Add internal transaction lifecycle hooks on TypeScript's `Store` (`begin`, `savepoint`, `release`, `commit`, `rollback`, `rollbackTo`) and have `World` subscribe at open. That lets `World.inSavepoint`, `engine.step`, `ecs-talk` Segments, `migrateEDL` and `createFrameLoop` share one rollback stack for pending proxy writes, `defs` and `world.time` without coupling `Engine` to `World`.
- Keep explicit `flush()` on successful Host Steps. Restore pending proxy writes and deletions on rollback, even after a flush. Preserve earlier pending changes, proxy identity and open Change Scopes. Apply the same rollback rule inside Segments. To avoid regressing Arcade, snapshot only entities/components that are already dirty or queued for deletion when a transaction or savepoint opens (fixing the pre-existing `flush()`-before-rollback gap at the same time); for clean entities mutated inside the savepoint, record `(eid, component)` with zero cloning on the happy path and refill their cached data objects from the rolled-back Store only if rollback happens.
- Commit each Frame's fractional clock advance, allocations, Event consumption and final flush together. Restore the clock and Frame System schedule on failure. Keep the Frame clock separate from the engine's integer World time, stored via an explicit TypeScript-only Store operation (backing `ecs_meta` `'time'` in SQLite).
- Match Event types in TypeScript over stored values, preserving exact and wildcard matching, ordering and pending deletion behaviour. Push `['event', 'at', '<=', world.time]` into `StoreQuery.where` for due queries, and push exact type filters (`==` / `in`) into `StoreQuery.where` whenever no wildcard is present; only filter types in TypeScript for wildcards. Use `asProxy: false` in `getEvents` and `getAllEvents`. Standalone `runEvents()` retains its existing semantics. Earlier deletions can remain pending if a later handler throws. An enclosing Frame or Step supplies rollback.
- Import both JSON shapes through a Store savepoint and an internal operation for explicit entity IDs. Preserve gaps. Caller-supplied SQL and SQLite file helpers remain SQLite capabilities through [#27](https://github.com/odogono/odgn-ecs/issues/27).

## 5a. Adapter portability and exclusive pumping

Drive the Pump exclusively and manually with Fuel Slices disabled in both adapters while retaining per-Run limits. Add the transactional test outbox (honouring nested rollback) to the portable test wrapper backend and run the adapter Step corpus against both the wrapper and SQLite.

For ID reuse, verify fresh adapters against the committed records. Until [#41](https://github.com/odogono/odgn-ecs/issues/41) settles live Handle lifetime, prevent the existing Script Group from seeing a replacement, even within an open Step. Rebuild the Group from committed state before dispatching or pumping further work on the replacement.

Landing PR 5a unblocks [#26](https://github.com/odogono/odgn-ecs/issues/26) (memory Worlds) without waiting on upstream NorthTalk.

## 5b. Shared Segment coordinator (NorthTalk #2556)

Once [NorthTalk #2556](https://github.com/odogono/odgn-talk/issues/2556) ships and the pins are updated, join `timer` and transactional output operations into the same Segment coordinator while keeping existing `timer` and `show` Script syntax. The NorthTalk 0.15.0 pin bump intentionally adopts NorthTalk ADR 0185 for `clock.now` (`ask clock for now`, replacing `ask clock to now`).

Test a Segment that schedules a timer or writes transactional output before a Component change, after it and alone. A Segment rollback must preserve earlier Step work. A Step rollback must also undo released Segments. The Host remains responsible for irreversible external effects.

## Verification across the PRs

Use the portable test wrapper backend (introduced in PR 2, extended with failure injection in PR 3 and a transactional test outbox in PR 5a) to run applicable Store, EDL, engine and adapter cases against both the wrapper and SQLite. Replace the test outbox when Host collections arrive.

Follow [ADR 0001](../adr/0001-shared-behaviour-changes-every-implementation-in-one-pr.md) in each PR. Change shared rules, corpus cases where expressible and both implementations together. Cover TypeScript extensions in TypeScript. Run `bun run check` and both directions of `bun run check:interchange` on every PR, and run `bun run bench` before and after PR 2 and PR 4 to confirm Arcade Frame times stay within baseline noise. Verify the NorthTalk pins when updating the adapters.
