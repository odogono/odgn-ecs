# Read-only World and System inspection

[Issue #79](https://github.com/odogono/odgn-ecs/issues/79) delivers [ADR 0010](../adr/0010-keep-inspection-independent-of-gameplay.md) in three independently usable stages. Keep the issue open through all three. Each stage lands the shared rules, applicable corpus cases and both implementations together under [ADR 0001](../adr/0001-shared-behaviour-changes-every-implementation-in-one-pr.md). Exercise memory and SQLite in both languages and Mnesia in Elixir.

## 1. Inspect the current World

Expose focused reads through `@odgn/ecs/inspect` and `OdgnEcs.Inspect`. Let a Host inspect a selected Entity without capturing a complete World. Paginate large results.

- List Component Definitions and query Entities. Show an Entity's Components, Definition name and Lineage when present. Include pending TypeScript values and distinguish them from stored values.
- Pair each Entity ID with an opaque lifetime identifier. Delete an Entity and explicitly insert a replacement under its ID. Verify that inspection distinguishes them and that rolling back the replacement restores the original identity.
- Follow incoming and outgoing References with their Component Definition and property. Exercise a pending deletion followed by a failed flush and a retry.
- Read the current Change set without consuming it. Repeated inspection must leave the Host's next take unchanged.
- Identify engine World time, Frame time and direct System time separately. Read System schedules using the [read-only schedule behaviour](https://github.com/odogono/odgn-ecs/issues/70). Check fresh and populated SQLite Worlds with query-only mode enabled. An unseen System must remain unarmed.

Check that changing a returned nested value leaves the World and subsequent reads untouched. Expect `busy` during an asynchronous Step, a direct System, a Frame, a Pump, an explicit Host transaction and a standalone savepoint. Repeat the read after each finishes. Leave a pending TypeScript write in place to show it remains visible.

## 2. Record changes and System execution

Provide independent, detachable recorders with bounded history and reads by sequence number. Cover direct Store Systems, engine Steps and TypeScript Frames. Demonstrate a browser Host attaching, reading and detaching a recorder without relying on a game schema or UI framework.

- Apply the same `busy` checks to attachment. Start two recorders at different times. Take and discard the Host's Change set between writes. Check the distinct histories, optional previous values, matched Entity ID limits, record and payload limits, eviction counts and explicit omissions.
- Test both nesting orders. Release an inner savepoint and roll back the outer transaction. Then roll back an inner savepoint and commit the outer transaction. Verify execution and transaction outcomes separately, including when the recorder has already evicted the execution.
- Exercise a failed direct System with a committed write, an unknown commit outcome and two Systems changing one Component in a Frame. Retry a rolled-back Frame at the same time and distinguish the attempts by sequence number.
- Verify that a direct TypeScript System returns the identical Promise and preserves rejection handling. Check the awaited outcome when the engine runs it.
- Inject a recorder fault. Check that the other recorder continues, the failed recorder retains history and diagnostics, and the Host receives the original result or exception.
- Read retained history after manual detach, Store closure and successful Restore or Fork. Check that a failed replacement leaves recording active. Verify that a historical Entity and a replacement under the same ID remain distinguishable.
- Compare controls with inspection disabled and enabled. Require matching gameplay fingerprints, World time, pending work, Host Change sets and execution order. Include failed Steps and retries.

Use the [browser Worker benchmark](../../bench/README.md) to compare the pre-change implementation with the new implementation running with inspection disabled. Alternate repeated trials on the same runtime, backend and workload. Verify matching replay fingerprints. Investigate sustained regressions above 2% and report the cost of enabled recording separately.

## 3. Inspect Active Runs

The NorthTalk adapters need a public, read-only query in both upstream implementations before this stage can ship. It must report Runs already suspended when inspection begins and identify the actual target of each Run. The [pinned NorthTalk Run accounting reports](https://github.com/odogono/odgn-talk/blob/f72b44b7961784d4b4867d463a06ea22f8e6175e/spec/09-embedding.md#run-accounting) alone cannot establish that target.

Expose loaded Scripts and Active Runs through the optional adapters. Show the difference between an EDL declaration, a loaded Script and an unfinished Run. Test a nested send between Entities sharing an Atom, a suspended Run observed after attachment and a Service Script with no Entity Receiver.
