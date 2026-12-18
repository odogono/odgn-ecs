# Host-controlled resumable Script execution

A Host such as a single-player browser game needs to deliver ordered batches of Script messages synchronously inside a frame, manage its own dialogue and input queue, enforce one shared budget across cascading reactions, save and restore active Runs, and expose named Host operations without granting Scripts arbitrary Component writes ([#77](https://github.com/odogono/odgn-ecs/issues/77)).

**Put these primitives synchronously on the NorthTalk adapters (`@odgn/ecs-talk` and `OdgnEcsTalk`), keep game-specific dialogue and input policy in the consumer, and keep shared behaviour in parity across TypeScript and Elixir under [ADR 0001](0001-shared-behaviour-changes-every-implementation-in-one-pr.md).**

## Adapter layer instead of synchronous Engine Steps

TypeScript's `Engine.step` is asynchronous because `Request` and `Decision` outcomes settle through Promises. Making `Engine.step` synchronous would either break that contract or split the engine into two execution paths.

Instead, the NorthTalk adapters expose synchronous host-controlled execution directly: `broadcast`, `deliverService`, custom-target delivery, `loadScript`, ordered `deliverBatch` with an optional `between` hook, **Execution budgets**, and Group `save`/`restore`. Hosts that drive their own loop call the adapter synchronously without yielding. Hosts that use `Engine` compose with the same adapter and retain [Step rollback](../../spec/engine.md#engine-and-adapter) (`#69`).

## Named Host operations without arbitrary Component writes

Today the adapters always grant every Script the full `world` Capability, exposing `change`, `remove`, `moveTo`, `destroy` and `show`. Splitting `world` into separate Capabilities would break existing Scripts and Hero World.

Instead, the adapters accept a `world` access policy:

- `'full'` (default): preserves existing behaviour.
- `'read-only'`: exposes only read lookups (`find`, `named`, `resolve`).
- `'none'`: omits the `world` Capability completely.

Hosts expose their own named operations through `capabilities` and `grants`, optionally joining `talk.segmentCoordinator` for Store savepoints. A general `loadScript` loader lets Hosts load ownerless or custom-Host-Object-owned Scripts under the same policy, grants and limits instead of bypassing the adapter via `group.load`.

## Execution budgets, faults and latching

Per-Run limits cannot stop Scripts that repeatedly trigger fresh Runs across cascading callbacks. A Host opens an **Execution budget** with a fuel cap and a Delivery cap shared across repeated deliveries, including re-entrant deliveries emitted from Host Capability callbacks during a Pump.

- Each Host delivery call (including a `broadcast`) charges 1 Delivery; fan-out and internal Script-to-Script sends are bounded by the shared fuel cap. `deliverBatch` charges the entire batch before enqueueing any item.
- Fuel is bounded inside NorthTalk's Pump (`fuelCap` in TypeScript and `fuel_slice: remaining` in Elixir, updating the engine spec's unconditional `fuelSlice: 0` rule whenever a budget is active). Unbudgeted Pumps keep `fuelSlice: 0`.
- In budgeted execution, `errored`, `limit fault`, `effect failed`, `dropped` and budget exhaustion abort execution and propagate a structured error naming the reason, responsible Script, Delivery/message, Scripts that ran, recent Deliveries and fuel used. Exhaustion is reported distinctly from a per-Run `limit fault`.
- On any fault or exhaustion, the adapter **latches stopped** by default — refusing further Deliveries, Pumps and saves so a partial Step can never silently continue or overwrite a good checkpoint.
- When running inside an enclosing `#69` `beginStep`/`rollbackStep` transaction, `rollbackStep` may clear the latch and continue **only** when every touched or faulted Run originated in that rolled-back Step and no pre-existing Run, prior **Waiting input** or adopted **Pending call** was disturbed. Otherwise the latch stands, matching [ADR 0006](0006-retry-storage-without-repeating-a-step.md).

## Saving, restoring and Entity lifetimes

In NorthTalk, `resolve(kind, id)` runs during `restore`, so re-binding `entity`, `atom` and Service Host Objects and tracking `#71` Entity lifetimes requires the adapter to own Group restoration rather than adopting an arbitrary externally constructed `Group`.

- `save` refuses when the adapter is latched stopped, while a Pump or Segment is active, or while uncommitted Entity deletion holds are pending.
- A dedicated `restore` constructor runs NorthTalk's restore, re-binds live World Entities to their current `#71` generations, retires missing saved Entity IDs, rejects a snapshot whose already-disposed `entity` object collides with a currently live Entity ID, accepts custom `objectKinds`/`resolve` for Host-owned objects, reconstructs adapter tracking tables (`handles`, `atomObjects`, `positions`, `copies`, `services`, `entityScripts`), and accepts optional `atomSources` (failing clearly if a post-restore Entity later needs an unseen `atom@path` copy without its source).
- Under [ADR 0008](0008-allocate-entity-ids-for-the-open-store.md) (`#71`), reopening a Store starts its allocation counter at `max(live eid)`. If a saved Group holds a retired/disposed `entity` ID above that maximum, automatic creation after restore would collide with the retired Handle. `restore` therefore advances the open Store's allocation counter past the highest saved `entity` ID it observes, without changing the World file format.
- `restore` defaults to `onMismatch: 'reject'` and `allowLoss: false`. Callers may opt into `'reload changed'` (with `keepMailbox`) or `'variables only'`; unless `allowLoss: true`, `restore` refuses whenever `discardedRuns`, `abandonedCalls` or `droppedMessages` is non-empty so idle-Script reloads succeed while active work is never silently dropped.
- `restore` returns the restored **Pending calls** alongside the adapter and refuses the first `pump` until the Host has explicitly settled or adopted every Pending call, preventing an overlooked call from silently failing as `call lost`.
- `delivery(call)`'s arbitrary Host term is not persisted by NorthTalk and is ephemeral across `restore`; Hosts store any persistent correlation alongside the snapshot.

## Parity and documented TypeScript-only extensions

NorthTalk `0.18.0` supports `save`, `restore`, Pending call adoption (`settle`), and bounded Pumps in both TypeScript and Elixir, so all core rules above are shared across both languages with specification and corpus coverage. Two platform-specific capabilities remain documented TypeScript-only extensions:

- External-source snapshots (`save({ sources: 'external' })` and `scriptSources` on restore), which exist only in NorthTalk's native TypeScript Core.
- Browser entry points: `@odgn/ecs-talk/lean` imports `@northtalk/ts/lean` with no stdlib side effects (mirroring `@northtalk/ts` vs `@northtalk/ts/lean`), while `@odgn/ecs-talk` stays backwards-compatible.

## Considered options

- **Making `Engine.step` synchronous:** rejected because `Request`/`Decision` outcome settlement in TypeScript is asynchronous and hosts with custom queues do not need `Engine`'s `Waiting input` table.
- **Adopting an externally restored `Group`:** rejected because NorthTalk resolves Host Objects during `restore`; binding `entity`/`atom` Handles and `#71` lifetimes afterwards cannot recover disposed objects or generation tracking cleanly.
- **Shipping a built-in dialogue/input queue in `ecs-talk`:** rejected because scrolling, reading holds, key bindings and prompt policies are game-specific and belong in the consumer.
- **Always clearing the fault latch on rollback:** rejected because `#69`'s `cancelCausalWork(stepRoots)` cannot undo progress or side effects in pre-existing suspended Runs or already-settled Pending calls.
- **Making `@odgn/ecs-talk`'s root export lean immediately:** rejected because existing consumers may rely on `@odgn/ecs-talk` registering NorthTalk's stdlib libraries; a dedicated `@odgn/ecs-talk/lean` entry point avoids a breaking change while matching `@northtalk/ts/lean`.

## Consequences

- `spec/engine.md` updates its pumping rule to permit bounded fuel slices/caps while an Execution budget is active, while keeping `fuelSlice: 0` when unbudgeted.
- [Reload stage 3](../plans/reload.md#3-script-reload) (`#80`) can build directly on the adapter's `save`/`restore`, Pending call adoption and continuity checks.
- The [delivery plan](../plans/host-controlled-northtalk.md) details the public API, stages and verification scenarios.
