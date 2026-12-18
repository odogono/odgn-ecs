# Host-controlled resumable NorthTalk execution

[Issue #77](https://github.com/odogono/odgn-ecs/issues/77) delivers [ADR 0013](../adr/0013-host-controlled-resumable-script-execution.md) across `@odgn/ecs-talk` and `OdgnEcsTalk`. Every shared behaviour lands with its rule in `spec/engine.md`, applicable corpus or shared parity tests and both implementations under [ADR 0001](../adr/0001-shared-behaviour-changes-every-implementation-in-one-pr.md). Keep all game-specific dialogue and input-queue policy out of `odgn-ecs`.

## Public API shape

| Capability | TypeScript (`@odgn/ecs-talk`, `@odgn/ecs-talk/lean`) | Elixir (`OdgnEcsTalk`) |
| --- | --- | --- |
| World access policy | `createEcsTalk(world, { worldAccess: 'full' \| 'read-only' \| 'none' })` | `start(world, world_access: :full \| :read_only \| :none)` |
| General Script loader | `talk.loadScript(name, source, opts?)` | `load_script(talk, name, source, opts)` |
| Ordered deliveries | `talk.broadcast(...)`, `talk.deliverService(...)`, `talk.deliverTo(obj, ...)`, `talk.deliverBatch(items, now, opts?)` | `broadcast/4`, `deliver_service/5`, `deliver_to/5`, `deliver_batch/4` |
| Shared Execution budget | `talk.withBudget(limits, fn)` / `deliverBatch(..., { budget })` | `with_budget(talk, limits, fun)` / `deliver_batch(..., budget: ...)` |
| Save & restore | `talk.save(opts?)`, `restoreEcsTalk(world, saved, opts)` | `save(talk)`, `restore(world, saved, opts)` |
| Settle Pending calls | `talk.settle(callId, settlement)` | `settle(talk, call_id, settlement)` |
| Reports | `onReport?: (report) => void` | `on_report: (report -> any())` |

TypeScript-only documented extensions:
- `talk.save({ sources: 'external' })` and `scriptSources` on `restoreEcsTalk` (native TS Core only).
- `@odgn/ecs-talk/lean` built on `@northtalk/ts/lean` with no stdlib side effects.

## 1. Access policy, general Script loading and ordered batch delivery

- Add `worldAccess` (`'full'` default, `'read-only'`, `'none'`). Verify Scripts cannot call `change`, `remove`, `moveTo`, `destroy` or `show` under `'read-only'` or `'none'`, while Host-supplied Capabilities work and can still join `talk.segmentCoordinator` for Store savepoints.
- Add `loadScript(name, source, opts?)` supporting ownerless Scripts and custom Host Object owners while enforcing the adapter's `worldAccess`, default grants and limits.
- Add `broadcast`, `deliverService`, custom-Host-Object delivery and synchronous `deliverBatch(items, now, opts?)` supporting an optional `between` hook and optional `onReport` callback.

## 2. Shared Execution budget, fault propagation and `#69` interaction

- Enforce one **Execution budget** (`fuel`, `deliveries`) across repeated and re-entrant deliveries within a budgeted scope:
  - Charge the full batch before enqueueing; count 1 Delivery per Host delivery or `broadcast` call; bound fan-out and internal Script-to-Script chains by the remaining fuel cap.
  - Pass remaining fuel into NorthTalk's Pump (`fuelCap` in TS, `fuel_slice: remaining` in Elixir). Keep `fuelSlice: 0` when unbudgeted.
  - Share the enclosing active budget when a Host Capability callback emits follow-up deliveries mid-Pump.
- Treat `errored`, `limit fault`, `effect failed`, `dropped` and budget exhaustion as faults in budgeted runs. Propagate a structured error carrying `reason`, `script`, `delivery`/`message`, `scriptsRan`, `recentDeliveries` and `fuelUsed`, distinguishing budget exhaustion from a per-Run `limit fault`.
- Latch the adapter stopped on fault or exhaustion, refusing further Deliveries, Pumps and `save`.
- Verify `#69` interaction: inside `Engine.step` (`beginStep`/`rollbackStep`), a fault or exhaustion caused solely by work admitted in that Step rolls back via `cancelCausalWork` and clears the latch; if a pre-existing Run resumed or a prior Waiting input / adopted Pending call was settled before the fault, the latch stays stopped.

## 3. Group save, restore, Pending calls and `#71` interaction

- Guard `save`: refuse when latched stopped, inside a Pump or active Segment, or while uncommitted Entity deletion holds exist.
- Implement `restore` (`restoreEcsTalk` / `OdgnEcsTalk.restore/3`):
  - Default `onMismatch: 'reject'` and `allowLoss: false`. Support `'reload changed'` (with `keepMailbox`) and `'variables only'`; refuse when `discardedRuns`, `abandonedCalls` or `droppedMessages` is non-empty unless `allowLoss: true`.
  - Bind saved `entity` IDs present in the World to current `#71` generations; retire missing saved IDs; reject live World Entities colliding with already-disposed saved `entity` objects.
  - Advance the open Store's Entity ID allocation floor past the highest saved `entity` ID observed during restore (including retired/disposed IDs) without changing the World file format, so automatic `createEntity` after reopening a Store never collides with a retired Handle.
  - Accept custom `objectKinds` and a `resolve` fallback for non-`entity`/non-`atom` kinds; reconstruct `handles`, `atomObjects`, `positions`, `copies`, `services` and `entityScripts`; accept optional `atomSources` (and `scriptSources` in TS) and fail clearly if a post-restore Entity later requires an unseen `atom@path` copy without its source.
  - Return restored **Pending calls** and refuse the first `pump` while any Pending call remains unsettled.
  - Document that `delivery(call)`'s `host` term is ephemeral across restore.

## 4. Consumer-pattern verification, compatibility docs and browser entry points

- **Saved prompt scenario (both TS and Elixir):** Layer a minimal Host suspending capability and queue (no game policy in the adapter) and exercise:
  1. Run A performs an observable side effect, suspends on a prompt Pending call, and the Host buffers an answer.
  2. Run B suspends waiting on a second Pending call behind Run A.
  3. Save the Group (and in TS also test `sources: 'external'`), restore into a fresh adapter, and adopt both Pending calls.
  4. Verify pumping before settling/adopting is refused.
  5. Resume once: Run A consumes the buffered answer exactly once without repeating its pre-prompt effect, and Run B proceeds next without losing input.
  6. Repeat with an incompatible source edit (active Script changed) and verify explicit refusal without corrupting the saved checkpoint; repeat with an idle-Script edit under `'reload changed'` + `allowLoss: false` and verify clean restoration.
- **Browser entry points & NorthTalk compatibility:**
  - Export `@odgn/ecs-talk/lean` (importing `@northtalk/ts/lean` with zero stdlib side effects) alongside `@odgn/ecs-talk`.
  - Verify both entry points through `tools/pack` and browser-target builds (`bun run check:packages`).
  - Document compatible NorthTalk versions (`@northtalk/ts 0.18.0` / pinned `north_talk` ref, verified by `bun run check:northtalk`) and browser entry points in `impl/ts/ecs-talk/README.md` and `spec/engine.md`.
- **Checks:** `bun run check`, `bun run check:northtalk`, `bun run check:packages`, and `bun run check:interchange`.
