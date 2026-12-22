# Host-controlled resumable NorthTalk execution

[Issue #77](https://github.com/odogono/odgn-ecs/issues/77) delivered [ADR 0013](../adr/0013-host-controlled-resumable-script-execution.md) across `@odgn/ecs-talk` and `OdgnEcsTalk` in four stages. Each shared stage lands its spec updates, named corpus cases, and both implementations under [ADR 0001](../adr/0001-shared-behaviour-changes-every-implementation-in-one-pr.md). Keep all game-specific dialogue and input-queue policy out of `odgn-ecs`.

| Stage | Implementation | Current rules |
| --- | --- | --- |
| 1. Access, loading and delivery | Merged [#101](https://github.com/odogono/odgn-ecs/pull/101) | [Script execution](../../spec/engine.md#host-controlled-script-execution) |
| 2. Checkpoints and Pending calls | Merged [#102](https://github.com/odogono/odgn-ecs/pull/102) | [Checkpoints](../../spec/engine.md#adapter-checkpoints-and-pending-calls) |
| 3. Budgets and fault handling | Merged [#103](https://github.com/odogono/odgn-ecs/pull/103) | [Run budgets](../../spec/engine.md#shared-run-budgets-fault-propagation-and-segment-unwind-ordering) |
| 4. Browser entry points | Merged [#104](https://github.com/odogono/odgn-ecs/pull/104) | [Compatibility](../../spec/engine.md#northtalk-compatibility-and-browser-entry-points) |

> The design below records the work completed at `b6c0a99`. For current behaviour, follow the rules linked above.

## Public API shape

| Feature | TypeScript (`@odgn/ecs-talk`, `@odgn/ecs-talk/lean`) | Elixir (`OdgnEcsTalk`) |
| --- | --- | --- |
| World access policy | `createEcsTalk(world, { worldAccess: 'full' \| 'read-only' \| 'none' })` | `start(world, world_access: :full \| :read_only \| :none)` |
| General Script loader | `talk.loadScript(name, source, opts?)` | `load_script(talk, name, source, opts)` |
| Ordered Host sends | `talk.broadcast(...)`, `talk.deliverService(...)`, `talk.deliverTo(obj, ...)`, `talk.deliverBatch(items, now, opts?)` | `broadcast/4`, `deliver_service/5`, `deliver_to/5`, `deliver_batch/4` |
| Shared Run budget | `talk.withBudget(limits, fn)` / `deliverBatch(..., { budget })` | `with_budget(talk, limits, fun)` / `deliver_batch(..., budget: ...)` |
| Versioned checkpoint | `talk.save(opts?)`, `restoreEcsTalk(world, checkpoint, opts)` | `save(talk)`, `restore(world, checkpoint, opts)` |
| Settle Pending calls | `talk.settle(callId, settlement)` | `settle(talk, call_id, settlement)` |
| Reports | `onReport?: (report) => void` | `on_report: (report -> any())` |
| Store ID floor (internal/explicit) | `advanceEntityIdFloor(store, minId)` | `OdgnEcs.Store.advance_entity_id_floor(world, min_id)` |

TypeScript-only extensions (to be listed in `spec/README.md` under *Language-specific extensions*):
- `talk.save({ sources: 'external' })` and `scriptSources` on `restoreEcsTalk` (native TS Core only).
- `@odgn/ecs-talk/lean` built on `@northtalk/ts/lean` with no stdlib side effects.

## 1. Access policy, general Script loading and ordered batch delivery

- Add `worldAccess` (`'full'` default, `'read-only'`, `'none'`). Document that Host `grants` can already narrow `world`, while `worldAccess` adds clean omission (`'none'`) and a `'read-only'` preset. Verify Scripts cannot call `change`, `remove`, `moveTo`, `destroy` or `show` under `'read-only'` or `'none'`, while Host-supplied Capabilities work and can join `talk.segmentCoordinator`.
- Add `loadScript(name, source, opts?)` supporting ownerless Scripts and custom Host Object owners under the adapter's `worldAccess`, default grants and limits.
- Add `broadcast`, `deliverService`, `deliverTo` (custom Host Object), and synchronous `deliverBatch(items, now, opts?)` with an optional `between` hook and optional `onReport` callback.
- Specify `deliverBatch` ordering in `spec/engine.md`: guarantees **admission order** (enqueues the whole batch in caller order, then pumps until idle, invoking `between` after each Pump) and per-Script message order, while cross-Script turn order follows NorthTalk's Script load order.
- **Tests & corpus:** Add `corpus/steps/host-control.json` (covering `worldAccess`, `loadScript`, `broadcast`, `deliverService`, `deliverBatch` in reverse load order, and `between` re-pumping), plus native tests for custom Host Objects and `onReport`.

## 2. Versioned adapter checkpoints, Pending call settlement and `#71` floor

This stage has no upstream runtime blocker and unblocks [Reload stage 3](reload.md#3-script-reload) (`#80`).

- **Store allocation floor (`spec/store.md`, ADR 0008 addendum):** Add `advanceEntityIdFloor` / `advance_entity_id_floor` across memory, SQLite and Mnesia backends so `restore` can raise the open Store's next-ID counter past a checkpoint's retired Entity IDs without changing the World file format. Add `corpus/changes/entity-id-floor.json`.
- **Guard `save`:** Refuse when latched stopped, inside a Pump or active Segment, or while uncommitted Entity deletion holds exist.
- **Versioned checkpoint payload:** Pair NorthTalk's Group bytes with a versioned adapter envelope containing:
  - `worldId` (the World's identity),
  - `#71` Entity-lifetime state: bound Entity IDs (including Entities bound before a Handle was requested), retired IDs (including deletions without a Handle), and the allocation floor,
  - Script and Atom source identities (plus optional `atomSources` metadata).
- **Implement `restore` (`restoreEcsTalk` / `OdgnEcsTalk.restore/3`):**
  - Validate the checkpoint before replacing a running session. Keep World persistence separate from the adapter checkpoint (World file format unchanged): a Host persisting its World through `odgn-ecs` captures World and checkpoint at the same settled committed boundary, whereas a Host rebuilding from an external Save format supplies `mapEntity`.
  - **Same-World restore (default):** require `checkpoint.worldId` to match the target World, bind live saved Entity IDs 1:1 to current `#71` generations, restore retired IDs, reject live World Entities colliding with retired saved IDs, and call `advanceEntityIdFloor` with `checkpoint.allocationFloor`.
  - **Rebuilt-World restore (`mapEntity: (savedEid) => currentEid | undefined` / `:map_entity`):** validate that the mapping is injective (no two saved IDs map to the same live `currentEid`), every target Entity exists in the target World, and no retired saved ID maps to a live Entity; refuse unverified remappings or mismatched `worldId` when `mapEntity` is absent. Decouple `handles` (keyed by current `eid`) from NorthTalk's saved Host Object ID so saved object `"42"` can bind cleanly to `{ eid: 99 }`, and allocate non-colliding NorthTalk object IDs for any unmapped rebuilt or newly created Entities whose numeric ID is already occupied by a saved Host Object.
  - Default `onMismatch: 'reject'` and `allowLoss: false`. Support `'reload changed'` (with `keepMailbox`) and `'variables only'`; refuse whenever `discardedRuns`, `abandonedCalls` or `droppedMessages` is non-empty unless `allowLoss: true`.
  - **Edited idle Scripts on embedded restores (both languages):** Accept optional candidate sources on `restore`, compare them against the checkpoint's recorded source identities, refuse if any changed Script has Active Runs, Pending calls or messages that would be dropped, and explicitly call `NorthTalk.reload` (`carry_variables`, `keep_mailbox`) on idle changed Scripts after restore. Verify the idle Script executes the new code after restore.
  - **External-source snapshots (TS-only, `spec/README.md`):** Support `save({ sources: 'external' })` + `scriptSources` on `restoreEcsTalk` with the same `allowLoss: false` guard.
  - Test automatic creation after Store reopen, explicit ID reuse, mismatched `worldId` refusal, and rebuilt-World remapping (including a remapped Handle `"42" -> eid 99` alongside a distinct live Entity `42` in the rebuilt World).
  - Accept custom `objectKinds` and a `resolve` fallback for non-`entity`/non-`atom` kinds; reconstruct adapter tracking maps (`handles`, `atomObjects`, `positions`, `copies`, `services`, `entityScripts`); accept optional `atomSources` (failing clearly if a post-restore Entity later needs an unseen `atom@path` copy without its source).
  - Return restored **Pending calls** and refuse the first `pump` until every Pending call is settled (`settle`).
  - Document that `delivery(call)`'s Host term is ephemeral across restore.
- **Saved-prompt acceptance scenario (both languages, `corpus/steps/checkpoints.json` + native tests):** Layer a minimal Host suspending Capability and queue (no game policy in the adapter):
  1. Run A performs an observable side effect, suspends on a prompt Pending call, and the Host buffers an answer.
  2. Run B suspends waiting on a second Pending call behind Run A.
  3. Save a versioned checkpoint (and in TS also test `sources: 'external'`), restore into a fresh adapter, and verify pumping before settling Pending calls is refused.
  4. Settle/adopt both Pending calls and resume once: Run A consumes the buffered answer exactly once without repeating its pre-prompt effect, and Run B proceeds next without losing input.
  5. Repeat with an incompatible edit to an active Script (explicit refusal, original session intact) and with an edit to an idle Script under `'reload changed'` + `allowLoss: false` (clean restoration running the new idle Script code).

## 3. Shared Run budgets, fault propagation and Segment unwind ordering

**Prerequisite:** Upstream Elixir Group-wide `fuel_cap` support in `odgn-talk` (keeping `fuelSlice: 0` / `fuel_slice: 0` disabled in both languages per ADR 0006).

- Enforce one **Run budget** (`fuel`, `hostSends`) across repeated and re-entrant Host sends within a budgeted scope:
  - Charge the full batch before enqueueing; count 1 **Host send** per targeted send or `broadcast` call; bound fan-out and internal Script-to-Script chains by the remaining fuel cap.
  - Pass remaining fuel as a Group-wide `fuelCap` / `fuel_cap` into NorthTalk's Pump while keeping `fuelSlice: 0` / `fuel_slice: 0` everywhere.
  - Share the enclosing active budget when a Host Capability callback emits follow-up Host sends mid-Pump.
- **Fault propagation and unconditional latching (budgeted execution only):**
  - Unbudgeted `pump` keeps its existing non-latching behaviour.
  - Inside a Run budget, treat `errored`, `limit fault`, `effect failed`, `dropped`, `host error`, unexpected `stop`, and budget exhaustion as faults. Propagate a structured error carrying `reason`, `script`, `delivery`/`message`, `scriptsRan`, `recentSends` and `fuelUsed`, distinguishing budget exhaustion from a per-Run `limit fault`.
  - Unconditionally latch the adapter stopped on budgeted fault or exhaustion (refusing further sends, Pumps and `save`). Recovery restores a checkpoint.
- **Preempted Segment unwind ordering (`#69` / ADR 0006):** When a budgeted Pump returns `sliced` with an open Segment savepoint inside an outer Store transaction, unwind the preempted Segment (`cancelCausalWork` and inspect its cancellation reports) **before** rolling back the outer Store transaction so savepoints stay nested and do not fail with `effect state unknown`.
- **Tests & corpus:** Add `corpus/steps/run-budget.json` covering two looping Scripts under a broadcast (proving Group-wide cap stops total fuel at the budget, not `N × budget`), Host-send exhaustion, re-entrant budget sharing, preempted Segment unwind-before-rollback in both adapters, unconditional fault latching, and unchanged unbudgeted behaviour.

## 4. Compatibility docs and browser entry points

- Export `@odgn/ecs-talk/lean` (importing `@northtalk/ts/lean` with zero stdlib side effects) alongside `@odgn/ecs-talk`, and record both TS-only extensions in `spec/README.md`.
- Verify both entry points through `tools/pack` and browser-target builds (`bun run check:packages`).
- Document compatible NorthTalk versions (`@northtalk/ts` and pinned `north_talk` ref, verified by `bun run check:northtalk`) and browser entry points in `impl/ts/ecs-talk/README.md`, `impl/elixir/odgn_ecs_talk/README.md`, and `spec/engine.md`.
- **Checks:** `bun run check`, `bun run check:northtalk`, `bun run check:packages`, and `bun run check:interchange`.
