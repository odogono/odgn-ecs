# Host-controlled resumable Script execution

A Host such as a single-player browser game needs to deliver ordered batches of Script messages synchronously inside a frame, manage its own dialogue and input queue, enforce one shared budget across cascading **Runs**, save and restore active Runs, and expose named Host operations without granting Scripts arbitrary Component writes ([#77](https://github.com/odogono/odgn-ecs/issues/77)).

**Put these primitives synchronously on the NorthTalk adapters (`@odgn/ecs-talk` and `OdgnEcsTalk`), keep game-specific dialogue and input policy in the consumer, and keep shared behaviour in parity across TypeScript and Elixir under [ADR 0001](0001-shared-behaviour-changes-every-implementation-in-one-pr.md).**

## Adapter layer instead of synchronous Engine Steps

TypeScript's `Engine.step` is asynchronous because `Request` and `Decision` outcomes settle through Promises. Making `Engine.step` synchronous would either break that contract or split the engine into two execution paths.

Instead, the NorthTalk adapters expose synchronous host-controlled primitives directly (`broadcast`, `deliverService`, custom-target delivery, `loadScript`, ordered `deliverBatch` with a `between` hook, **Run budgets**, and versioned checkpoint `save`/`restore`). Hosts that drive their own loop call the adapter synchronously without yielding, while Hosts that use `Engine` compose with the same adapter.

NorthTalk drains Host inputs in call order but schedules Scripts in load order. `deliverBatch` therefore guarantees **admission order** and per-Script message order, while cross-Script turn order follows NorthTalk's load order. A Host that needs strict cross-Script effect order between two items submits separate batches or pumps between them.

## Named Host operations and `world` access policy

Both adapters already merge Host-supplied `grants` over the default `world` Grant, so a Host can narrow `world` today by passing a partial Grant. However, map merging cannot remove the default `world` Grant cleanly, and hand-building a read-only Grant is repetitive boilerplate.

The adapters therefore add a `worldAccess` policy (`'full'` default, `'read-only'` for lookup operations only, or `'none'` to omit `world` completely) alongside a general `loadScript` loader for ownerless or custom-Host-Object-owned Scripts. Hosts expose their own named operations through `capabilities` and `grants`, optionally joining `talk.segmentCoordinator` for Store savepoints.

## Run budgets, ADR 0006 savepoint nesting and unconditional latching

Per-Run limits cannot stop Scripts that repeatedly trigger fresh Runs across cascading callbacks. A **Run budget** shares one fuel cap and one **Host send** cap across repeated and re-entrant Host sends inside a budgeted scope (charging 1 Host send per targeted send or broadcast call, while fuel bounds broadcast fan-out and internal Script-to-Script chains).

**Reconciling [ADR 0006](0006-retry-storage-without-repeating-a-step.md):** ADR 0006 disables Fuel Slices because per-Script slicing can preempt a Script with an open Segment savepoint and let another Script run, breaking savepoint nesting. Fuel Slices **must stay disabled (`fuelSlice: 0` / `fuel_slice: 0`)** in both languages; per-Script `fuel_slice` cannot implement a shared Run budget. Instead, budgeted Pumps bound fuel with a **Group-wide fuel cap** (`fuelCap`), which halts the entire Group at once so no second Script can interleave while a Segment savepoint is open. Because pinned NorthTalk `0.18.0` (`21f8870`) exposes `fuelCap` only in TypeScript (`NorthTalk.Owner` in Elixir forwards only `fuelSlice`), upstream Elixir Group `fuel_cap` support in `odgn-talk` is a prerequisite for shared Run budget parity.

When a budgeted Pump hits `fuelCap` inside an open Segment (`sliced` with a live savepoint), the adapter must unwind the preempted Segment (`cancelCausalWork`) **before** rolling back any outer Store transaction. Rolling back the outer transaction first destroys the savepoint underneath NorthTalk and turns a clean preemption into an `effect failure` (`effect state unknown`).

Fault propagation and latching apply **only inside a Run budget**; unbudgeted Pumps keep their existing backwards-compatible behaviour. Inside a budget, any Run fault (`errored`, `limit fault`, `effect failed`, `dropped`, `host error`, unexpected `stop`) or budget exhaustion aborts execution, propagates structured diagnostics, and **unconditionally latches the adapter stopped** — refusing further sends, Pumps and saves. Even inside an enclosing `#69` Step, the latch is never conditionally cleared on rollback: if an earlier Segment in the same Step mutated a Script Variable and committed its Segment before a later Run faulted, Store rollback undoes the Store write while causal cancellation leaves the completed Segment's Script Variable intact. Recovery always restores a checkpoint.

## Versioned adapter checkpoints, World identity and ADR 0008

In NorthTalk, `resolve(kind, id)` runs during `restore`, so re-binding `entity`, `atom` and Service Host Objects requires the adapter to own restoration rather than adopting an externally constructed `Group`. Moreover, NorthTalk's snapshot alone is insufficient for an ECS adapter:

- NorthTalk skips `resolve` and reports an empty `disposed` list for already-retired Host Objects, and `spec/engine.md` binds Entity IDs even before a Handle is taken.
- A bare Group snapshot carries no **World ID** or Entity identity evidence, so quietly re-binding numeric Entity IDs against a mismatched or reallocated World would silently pair Handles with the wrong Entities.

`save` therefore produces a **versioned adapter checkpoint** pairing NorthTalk's Group bytes with the World ID, `#71` Entity-lifetime state (bound IDs, retired IDs including deletions without a Handle, and the allocation floor), and Script source identities. `save` refuses while latched stopped, inside a Pump or Segment, or while uncommitted Entity deletion holds exist. The World file format stays unchanged ([ADR 0002](0002-the-storage-format-is-versioned-apart-from-the-packages.md)); a Host persisting its World through `odgn-ecs` captures the World snapshot and `talk.save()` at the same settled committed boundary, while a Host rebuilding its World from an external Save codec pairs its Save with `talk.save()` and supplies an explicit identity mapping on `restore`.

`restore` validates the checkpoint before replacing a running session:

- **Same-World restore (default):** requires `checkpoint.worldId` to match the target World, binds live saved Entity IDs 1:1 to their current `#71` generations, keeps retired saved IDs retired, and refuses if a live World Entity collides with a retired saved ID.
- **Rebuilt-World restore (explicit Host mapping):** when a Host rebuilds an equivalent World in a different Entity allocation order, it supplies an explicit identity mapping (`savedEid -> currentEid | undefined`). `restore` validates that the mapping is injective, that every target Entity exists, and that no retired saved ID maps to a live Entity. Because NorthTalk retains the original saved Host Object ID (for example `"42"` even when mapped to rebuilt Entity `99`), the adapter decouples `handles` (keyed by current `eid`) from NorthTalk's internal object ID and allocates non-colliding NorthTalk object IDs for any unmapped or newly created Entities.
- **Continuity and Pending calls:** `restore` defaults to rejecting any source mismatch or lost work (`allowLoss: false`), supports explicit idle-Script updates on embedded restores by comparing source identities and reloading only idle changed Scripts, and refuses the first `pump` until every restored **Pending call** is settled.

Under [ADR 0008](0008-allocate-entity-ids-for-the-open-store.md), reopening a Store resets automatic Entity ID allocation to `max(live eid)`. Restoring a checkpoint with a higher retired Entity ID requires advancing the open Store's allocation counter past the checkpoint's floor. This adds a Store-level floor operation documented in `spec/store.md` and an addendum to ADR 0008 without changing the World file format.

## Parity and documented TypeScript-only extensions

All shared rules above land in both TypeScript and Elixir with specification and corpus coverage. Two platform-specific extensions are documented as TypeScript-only in `spec/README.md` (*Language-specific extensions*):

- External-source snapshots (`save({ sources: 'external' })` and `scriptSources` on restore), which exist only in NorthTalk's native TypeScript Core and are used by browser consumers that carry Script sources in their build.
- `@odgn/ecs-talk/lean`, built on `@northtalk/ts/lean` with no stdlib side effects (matching `@northtalk/ts` vs `@northtalk/ts/lean`), while `@odgn/ecs-talk` stays backwards-compatible.

## Considered options

- **Making `Engine.step` synchronous:** rejected because `Request`/`Decision` outcome settlement in TypeScript is asynchronous and hosts with custom queues do not need `Engine`'s `Waiting input` table.
- **Using Elixir `fuel_slice: remaining` for Run budgets:** rejected because Fuel Slices are per-Script (N looping Scripts spend N × remaining), `fuel_slice: 0` disables slicing right at exhaustion, and slicing lets another Script run while a Segment savepoint is open (violating ADR 0006).
- **Conditionally clearing the fault latch on `#69` Step rollback:** rejected because Store rollback cannot undo Script Variables written by an earlier completed Segment in the same Step, and tracking whether any Run was disturbed is fragile.
- **Saving raw NorthTalk Group bytes without adapter metadata:** rejected because NorthTalk omits retired objects from `resolve`/`disposed`, does not track Entity IDs bound without a Handle, and cannot verify World or Entity identity on restore.
- **Shipping a built-in dialogue/input queue in `ecs-talk`:** rejected because scrolling, reading holds, key bindings and prompt policies are game-specific and belong in the consumer.
- **Making `@odgn/ecs-talk`'s root export lean immediately:** rejected because existing consumers may rely on `@odgn/ecs-talk` registering NorthTalk's stdlib libraries.

## Consequences

- `spec/engine.md` records Group-wide `fuelCap` pumping under active Run budgets (while keeping `fuelSlice: 0` / `fuel_slice: 0` everywhere), unwind-before-rollback ordering, versioned checkpoints, and Pending call settlement.
- `spec/store.md` and ADR 0008 record advancing the open Store's Entity ID allocation floor across all Store backends.
- `spec/README.md` lists external-source snapshots and `@odgn/ecs-talk/lean` under *Language-specific extensions*.
- [Reload stage 3](../plans/reload.md#3-script-reload) (`#80`) builds directly on Stage 2's versioned checkpoints, Pending call settlement and continuity checks.
- The [delivery plan](../plans/host-controlled-northtalk.md) details the public API, stages and corpus cases.
