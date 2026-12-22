# Preflight and Reload

[Issue #80](https://github.com/odogono/odgn-ecs/issues/80) delivered [ADR 0012](../adr/0012-reload-edl-and-scripts-together.md) in three stages. Each stage includes the shared specification, applicable corpus cases and both implementations under [ADR 0001](../adr/0001-shared-behaviour-changes-every-implementation-in-one-pr.md).

| Stage | Implementation | Current rules |
| --- | --- | --- |
| 1. Preflight | Merged [#93](https://github.com/odogono/odgn-ecs/pull/93) | [EDL Reload](../../spec/edl.md#edl-reload) |
| 2. EDL Reload | Merged [#96](https://github.com/odogono/odgn-ecs/pull/96) | [EDL Reload](../../spec/edl.md#edl-reload) |
| 3. Script Reload | Merged [#109](https://github.com/odogono/odgn-ecs/pull/109), [#110](https://github.com/odogono/odgn-ecs/pull/110) | [EDL Reload](../../spec/edl.md#edl-reload) and [Engine](../../spec/engine.md) |

> The design below records the work completed at `483ac2b`. For current behaviour, follow the rules linked above.

Exercise memory and SQLite in both languages and Mnesia in Elixir. Use the shared EDL cases for reconciliation and the Step cases for Script continuity. Cover live proxies, runtime callbacks and backend failures in native tests. Run the World interchange checks at each stage.

## Public API

| Operation              | TypeScript in `@odgn/ecs/reload`      | Elixir in `OdgnEcs.Reload` |
| ---------------------- | ------------------------------------- | -------------------------- |
| Start a Reload session | `createReloadSession(world, options)` | `new/2`                    |
| Inspect a candidate    | `preflightReload(session, candidate)` | `preflight/2`              |
| Apply a ready plan     | `applyReload(session, plan)`          | `apply/2`                  |

The session associates the live World with its last successful Composition, verified sources and optional adapter. Keep that evidence outside persistent storage. Supply NorthTalk integration through the optional Talk packages. A Host using only EDL can use Reload without installing NorthTalk. The Host owns file watching, UI, automatic approval, restart and production Save policy.

For example, an EDL edit to a World with a Script adapter can use the following calls.

```ts
import {
  applyReload,
  createReloadSession,
  preflightReload,
} from "@odgn/ecs/reload";

const session = createReloadSession(world, {
  composition: original,
  adapter: talk,
});
const preview = preflightReload(session, { edl: candidate });
if (preview.status === "ready") {
  const result = applyReload(session, preview.plan);
  // The Host checks the outcome before continuing play.
}
```

Return expected outcomes through a TypeScript discriminated union with a `status` field and Elixir tagged tuples. In Elixir, return updated immutable values on success. Reserve exceptions for programming errors and unexpected failures.

## 1. Preflight

Deliver session creation and read-only EDL previews first. Report proposed changes and conflicts without applying them. Check that repeated previews preserve Entity allocation, the Change set, World time, schedules, active and suspended work, and queued input. Exercise each [busy condition](../adr/0012-reload-edl-and-scripts-together.md#keeping-play-intact), including pending TypeScript writes. Verify the Host can continue playing after a refusal.

### Evidence and candidate inputs

Retain the last successful Composition and the exact loaded Script sources. Check that the available evidence covers anonymous Entities from Build, symbolic targets of References and the actual loaded versions of Scripts. A later Migration can skip anonymous Entities. A matching EDL hash alone cannot establish what the Build created. Accept equivalent evidence after reopening only when verified. Return `restart_required` when required evidence is missing.

Freeze the inspected candidate, including includes, Scripts and resolved dependencies. Edit a file after Preflight and check that application uses the inspected snapshot without another file read.

Validate the combined proposed World in isolation. Check required values, Component Definitions, uniqueness and References, including conflicts between individually valid edits. Never write speculatively to the live World, invoke gameplay callbacks, refresh live proxy caches or change the live Script Group. Represent new Entities by Definition name, including References to them. Do not reserve or predict Entity IDs. If a constraint depends on a future numeric ID and cannot be verified symbolically, refuse the transition as unproven.

### Preflight outcomes and diagnostics

Check `busy` before inspecting the candidate. Otherwise collect independent diagnostics and choose the first applicable outcome in this order.

| Outcome            | Meaning                                                 |
| ------------------ | ------------------------------------------------------- |
| `busy`             | Retry at a settled boundary.                            |
| `invalid`          | The candidate itself is invalid. Correct the source.    |
| `restart_required` | Safe application to this session cannot be established. |
| `conflict`         | The candidate and live state are incompatible.          |
| `ready`            | The Host can inspect an immutable Reload plan.          |

Only `ready` supplies an applicable plan. Expose detached proposed changes, preserved values, diagnostics, affected Scripts and identity mappings. Keep execution details private. To request a different edit, submit a revised candidate.

Follow [Composition's diagnostic conventions](../../spec/edl.md#validation-and-diagnostics) for stable codes, source identifiers, locations, explanations and related locations. Keep all independent problems even when another determines the outcome. Skip comparisons that need a failed Composition. For competing edits give the Definition name, property path, previous authored value, live value, candidate value and candidate Provenance when available. Represent absence separately from explicit `null`.

Sort diagnostics by source identifier, line, column and kind, breaking ties by affected Definition name and path. Use the same ordering in both languages. If one Atom supplies a property to twenty Entities and three have conflicts, report three conflicts even when all point at the same token.

### Validation across languages

Use [Store validation](../../spec/store.md#writing-and-reading-components) for Reload with the following shared rules. Leave existing Build and Migration behaviour unchanged. Cover [known differences](../../spec/discrepancies.md) directly in the Reload cases.

- Reject unknown properties. Use declared defaults for omissions and otherwise null for optional properties. Keep explicit null distinct from omission. Reject explicit null for a required property and reject omission of a required property without a default.
- Accept whole numbers such as `2.0` for integer properties when representable exactly. Reject integers outside ±9,007,199,254,740,991. Compare JSON structurally, ignoring object key order and equivalent numeric spellings.
- Reuse the resolved value of an unchanged omitted dynamic default. For a newly needed dynamic default, evaluate once in isolated preparation and freeze the value in the plan. Resolve new time defaults in UTC with millisecond precision in both languages. Keep date-only values as UTC calendar dates. Pass the frozen value explicitly when writing so ordinary Store defaults still resolve at write time. Advance the clock before application to verify that the reported, written and recorded values agree.
- Validate the final combined state, including retained Entities and Components created during play. A violation within the candidate is `invalid`. A constraint violation introduced by merging with play is a `conflict`. For example, a candidate name may already belong to an Entity created during play.
- Exercise two Entities swapping unique values. Stage the swap atomically where supported. If the backend cannot make a valid transition safely, report `restart_required` during Preflight.

### Property reconciliation

Compare effective values after inheritance, Overrides, Reference resolution and defaults. Exercise all five cases for a single property.

| Authored baseline | Live | Candidate | Decision                                |
| ----------------- | ---- | --------- | --------------------------------------- |
| 10                | 10   | 10        | Leave unchanged                         |
| 10                | 10   | 15        | Apply 15                                |
| 10                | 12   | 10        | Preserve 12                             |
| 10                | 12   | 12        | Accept 12                               |
| 10                | 12   | 15        | Report a conflict and refuse the Reload |

### Component presence

Include empty Components. Apply the same rules to static and Play state Components.

- If play alone removes a Component, preserve its absence. If the candidate edits that removed Component, report a conflict.
- If the candidate alone removes a Component, remove it. If play modified it, report a conflict.
- Accept a removal on both sides. Accept identical independent additions and report different independent additions as a conflict.
- Allow new Component Definitions. A change to an existing schema, including a changed default, requires restart in the initial version.

### Entity identity

Create new named Entities. Follow explicit `was` renames. Keep play-deleted Entities absent and report them as `missing` even when another Entity reuses the ID. Report names omitted from the candidate as `gone` and retain those Entities. Reload never prunes or invokes pruning callbacks. Changes to anonymous Entity declarations require restart because they lack a stable Definition name.

## 2. EDL Reload

Add application of compatible EDL changes. Test a gate whose x coordinate changed in EDL and whose y coordinate changed in play. Check list and JSON properties as whole values. Verify that explicit renames preserve Entity lifetimes and that a replacement with a reused ID cannot inherit the earlier Entity's identity.

### Application outcomes

| Outcome             | Host action                                                          |
| ------------------- | -------------------------------------------------------------------- |
| `applied`           | Continue with the updated session and application report.            |
| `busy`              | Retry at a settled boundary.                                         |
| `stale`             | Obtain a fresh plan.                                                 |
| `failed`            | Rollback is confirmed. Keep playing or retry from a fresh Preflight. |
| `recovery_required` | Stop and recover from committed state.                               |

Report actual Entity IDs by Definition name, applied and preserved changes, affected Scripts and updated authored source identity. Report an unchanged candidate as a successful no-op. A change in Provenance alone updates authored information without rewriting the live Component.

On success, record the candidate as the new Authored baseline. Exercise two successive Reloads to show the first preserves a change made in play and the second still recognises it.

### Plan validity

Bind a plan to the Reload session, open World and active Writer authority. A successful application consumes the plan, even for a no-op. Return `stale` for a reused plan or one superseded by another successful Reload. Keep consumption state shared across copies of the same plan. Test this with a retained copy of an earlier Elixir session value.

Immediately before application, recheck the assumptions behind the inspected result. Move the gate in play after Preflight and verify a stale plan cannot overwrite the move. Revalidate relevant Entity lifetimes, Authored baseline, live values and Script state under exclusive access. Reject plans after reopening, Restore, Fork or Writer replacement, even with an identical World ID or EDL hash. Explicitly replace an Entity under the same ID to test the lifetime check. Permit unrelated gameplay changes only where independence is established.

### Application and failure cases

- Prepare all fallible work that can be staged, including any replacement Group, before committing. Use one outer transaction for World writes, new Component Definitions and authored history. Allocate new Entity IDs during application and return the Definition name to ID mapping on success. Publish prepared state after confirmed commit with no intervening gameplay.
- Begin with unconsumed changes. Success contributes ordinary net changes to the existing Change set. Confirmed rollback restores the original set exactly. Neither path takes or discards it.
- Hold a TypeScript Component proxy through Preflight, successful application and a separate failed application. Check that surviving Components expose the correct committed values and that writes through the same proxy still flush.
- Inject failure after allocation. Confirm rollback before continuing with the previous session. Retry with fresh Preflight and verify that spent IDs are skipped. Check that Preflight and refusals before application spend none.
- Simulate a commit followed by a failed acknowledgement and separately an unconfirmed rollback. Stop execution, keep buffered input under Host control and require recovery from committed state. Never classify either outcome as a safe refusal.

### Changes that affect dispatch

Check EDL edits for changes to Lineage, Message Paths, Script ownership and Receiver identity. Suspend a handler before `pass` and change only an Atom's bases. A different parent may receive the suspended Delivery even though no Script text changed. Until stage 3 can establish compatibility, return `restart_required` for affected edits. Ordinary EDL value changes remain available independently.

## 3. Script Reload

Coordinate EDL and Script publication through the same session. Verify the engine subsequently delivers through the published adapter and any old Group receives no new work. Build on [#77](https://github.com/odogono/odgn-ecs/issues/77) for continuation support. Exercise Script changes alone and together with EDL. Refuse incompatible or unverified continuations without losing the original Group or applying any part of the candidate.

Suspend a Run at a prompt and buffer an answer in the Host. After successful Reload, let the Host deliver the answer and verify one result. Repeat with an incompatible Script edit and a position change. Verify the original position and Run survive refusal and the original session can still accept the answer once.

### Code and retained state

- Compare exact NorthTalk code identities, including source, ordered extensions and direct and transitive Library imports. Change a shared Library and check every importer, including each Atom Script copy. Even a comment edit to a Script with an Active Run requires restart under the current runtime. Exercise a compatible replacement of an independent idle Script while a prompt waits elsewhere.
- Support an explicit [Extend Script](https://github.com/odogono/odgn-talk/blob/f72b44b7961784d4b4867d463a06ea22f8e6175e/spec/10-save-and-restore.md#extend-script) operation when staging proves continuity. Never infer it from an edit to the base source. Reject a replacement that discards any Active Run, including one in an unrelated handler of the same Script.
- Carry existing Script Variables by name. Keep health at 63 when the initializer changes from 100 to 150. Initialize new variables. Require restart for a removed or renamed variable, an incompatible value shape, or a retained function whose code becomes stale. The Host owns application-specific conversions.
- Verify each Entity lifetime and Receiver, retired Handles, Owners, independent Atom Script copies, Service Scripts, Grants, Host bindings and limits. Include adapter-visible changes such as new Component properties. Refuse a lost binding, a revived Handle or a restore that silently disables a Capability.

### Messages, replies and deadlines

- Preserve queued Deliveries in order with their arguments, Receivers, routes and reply obligations. Require restart if work could become unhandled or be rerouted incompatibly. Test a queued message and a handler suspended before `pass` independently.
- Reconnect each pending Request to its Waiting input, callback and Delivery context. A restored Delivery ID alone cannot reconnect a future held by the Host. Require supported rebinding or adoption of pending Host Operations before the first Pump. Never reissue an Operation automatically.
- Keep a second Run waiting while a prompt has a buffered answer. Distinguish an answer still held by the Host from one already queued in NorthTalk. Reload twice before pumping. Verify one callback, one answer and no repeated external effect, including after a refused attempt.
- Preserve World time, absolute deadlines, remaining waits, timer ownership and destinations, random generator state, work order and execution budgets. Confirm that no timer fires during Reload and each is still due at the original instant. Compare subsequent execution with an uninterrupted session.

### Coordinating Script replacements with the World commit

[NorthTalk #2617](https://github.com/odogono/odgn-talk/issues/2617) tracks the atomic Script replacement needed for stage 3. In TypeScript and Elixir, send a Request that suspends at a prompt. Buffer the answer in the Host. Propose changes to two other, idle Scripts and an EDL property. Start each attempt with a fresh `ready` Preflight for the same candidate.

1. During application, inject a failure while preparing the second replacement after the first has been prepared. Expect `failed`. Verify the first Script retains its original code, variables and mailbox, the World property is unchanged and the Request is still pending.
2. Let both replacements prepare, then force a World write to fail. Expect `failed` after confirmed rollback. Verify the Request is still pending and the answer remains buffered. In the next Step, invoke both Scripts and verify that both run their original code against the original property value.
3. Retry without an injected failure. Keep gameplay paused from the final compatibility check through confirmed commit and publication. Verify the first subsequent Step sees both new Scripts and the new property together.
4. Have the Host deliver the buffered answer and verify the original caller receives one reply. Compare the callback count, delivery order and timer deadlines with uninterrupted play.

Repeat the successful attempt with the answer already queued in NorthTalk. Verify that Reload leaves it queued and the next Pump delivers it once without a second send from the Host.

Run a separate case where commit acknowledgement is lost. Keep input buffered and follow [commit recovery](../adr/0012-reload-edl-and-scripts-together.md#commit-and-recovery) before resuming either version.

### Runtime requirements

Check both pinned runtimes for a read-only way to establish current Group state, validate any existing checkpoint and account for Host state outside it. Compare Trace records and counters before and after successful and refused Preflight. Calling Save during Preflight changes the Trace. A [State Fingerprint](https://github.com/odogono/odgn-talk/blob/f72b44b7961784d4b4867d463a06ea22f8e6175e/spec/10-save-and-restore.md#the-state-fingerprint) covers only the runtime's saved state and the pinned Elixir public API lacks the equivalent live query.

Track read-only state verification, continuation evidence and pending work adoption as stage 3 dependencies alongside [#77](https://github.com/odogono/odgn-ecs/issues/77). Require supported operations in both languages. Refuse candidates when the necessary evidence is unavailable. A destructive fallback that keeps only variables cannot establish continuity.
