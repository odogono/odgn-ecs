# Read-only World and System inspection

[Issue #79](https://github.com/odogono/odgn-ecs/issues/79) delivered [ADR 0010](../adr/0010-keep-inspection-independent-of-gameplay.md) in three independently usable stages. Each stage lands the shared rules, applicable corpus cases and both implementations together under [ADR 0001](../adr/0001-shared-behaviour-changes-every-implementation-in-one-pr.md). Exercise memory and SQLite in both languages and Mnesia in Elixir.

| Stage | Implementation | Current rules |
| --- | --- | --- |
| 1. World, References and schedules | Merged [#90](https://github.com/odogono/odgn-ecs/pull/90), [#91](https://github.com/odogono/odgn-ecs/pull/91), [#92](https://github.com/odogono/odgn-ecs/pull/92) | [Inspection](../../spec/store.md#read-only-inspection) |
| 2. Changes and System execution | Merged [#94](https://github.com/odogono/odgn-ecs/pull/94), [#97](https://github.com/odogono/odgn-ecs/pull/97) | [Inspection](../../spec/store.md#read-only-inspection) |
| 3. Active Runs | Merged [#100](https://github.com/odogono/odgn-ecs/pull/100) | [Script inspection](../../spec/engine.md#inspecting-scripts-and-active-runs) |

> The design below records the work completed at `665fce7`. For current behaviour, follow the rules linked above.

## 1. Inspect the current World

Expose focused reads through `@odgn/ecs/inspect` and `OdgnEcs.Inspect`. Let a Host inspect a selected Entity without capturing a complete World. Paginate large results.

- List Component Definitions and query Entities. Show an Entity's Components, Definition name and Lineage when present. Include pending TypeScript values and distinguish them from stored values.
- Pair each Entity ID with an opaque lifetime identifier. Compare inspection results before and after each transaction that reuses an ID.
  - Commit a deletion and explicit insertion of a replacement together. Expect a different lifetime identifier under the same Entity ID.
  - Roll back both operations together. Expect the original Entity and lifetime identifier.
  - Commit the deletion first, then roll back the replacement in a separate transaction. Expect no Entity under that ID.
- Follow incoming and outgoing References with their Component Definition and property. Exercise a pending deletion followed by a failed flush and a retry.
- Read the current Change set without consuming it. Repeated inspection must leave the Host's next take unchanged.
- Identify engine World time, Frame time and direct System time separately. Read Store System schedules using the [read-only schedule behaviour](https://github.com/odogono/odgn-ecs/issues/70). Check fresh and populated SQLite Worlds with query-only mode enabled. An unseen System must remain unarmed. Stage 1 exposes the Frame clock. Each TypeScript loop keeps its own Frame System schedule in memory, outside the Store schedule API.

Check that changing a returned nested value leaves the World and subsequent reads untouched. Expect `busy` during an asynchronous Step, a direct System, a Frame, a Pump, an explicit Host transaction and a standalone savepoint. Repeat the read after each finishes. Leave a pending TypeScript write in place to show it remains visible.

## 2. Record changes and System execution

Provide independent, detachable recorders with bounded history and reads by sequence number. Cover direct Store Systems, engine Steps and TypeScript Frames. Show a browser Host querying an Entity, following a Reference and reading a bounded Recording before detaching the recorder. Keep the example independent of any game schema or UI framework.

- Apply the same `busy` checks to attachment. Start two recorders at different times. Take and discard the Store's Change set between writes. Check the distinct histories, record and payload limits, eviction counts and explicit omissions.
- Verify that previous values and matched Entity IDs appear only when requested. Check the limit on matched IDs. When one commit replaces an Entity under the same ID, verify that any previous value identifies the original lifetime and the resulting value identifies the replacement.
- Test both nesting orders. Release an inner savepoint and roll back the outer transaction. Then roll back an inner savepoint and commit the outer transaction. Verify execution and transaction outcomes separately, including when the recorder has already evicted the execution.
- Exercise a failed direct System with a committed write, an unknown commit outcome and two Systems changing one Component in a Frame. Retry a rolled-back Frame at the same time and distinguish the attempts by sequence number.
- Verify that a direct TypeScript System returns the identical Promise and preserves rejection handling. Check the awaited outcome when the engine runs it.
- Inject a recorder fault. Check that the other recorder continues, the failed recorder retains history and diagnostics, and the Host receives the original result or exception.
- Read retained history after manual detach, Store closure and successful Restore or Fork. Check that a failed replacement leaves recording active. Verify that a historical Entity and a replacement under the same ID remain distinguishable.
- Compare runs with inspection disabled and enabled. Require matching gameplay fingerprints, World time, pending work, Change sets taken by the Host and execution order. Include failed Steps and retries.

The [browser Worker benchmark](../../bench/README.md) compares memory and SQLite within one build. Add a mode that compares two builds on the same runtime, backend and workload. Alternate repeated trials of the pre-change build and the new build with inspection disabled. Verify matching replay fingerprints. Investigate sustained regressions above 2% and report the cost of enabled recording separately.

## 3. Inspect Active Runs

[NorthTalk #2597](https://github.com/odogono/odgn-talk/issues/2597) shipped the [read-only Live Runs query](https://github.com/odogono/odgn-talk/blob/21f8870a481a7d3d236d02eb89223957eb3fdbf0/spec/embedding/live-runs.md) in both pinned implementations. Use the actual target returned for each Run, including Runs already suspended when inspection begins. Run accounting alone cannot establish that target.

Expose loaded Scripts and Active Runs through the optional adapters. Show the difference between an EDL declaration, a loaded Script and an unfinished Run. Test a nested send between Entities sharing an Atom, a suspended Run observed after attachment and a Service Script with no Entity Receiver.
