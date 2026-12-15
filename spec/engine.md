# Engine and adapter

A Host can run Steps, advance World time, schedule Systems and handle its own timers without a Script adapter. In that case there is no Script deadline and pumping does nothing. Sending a Delivery requires an adapter. Without one the Step fails and rolls back, and the Host can run the next Step.

The engine stores World time, timers and Waiting inputs through the [Store contract](store.md#engine-state). A Host handler registered for a timer's script name receives the timer and decides when to remove it. Otherwise the engine delivers the timer to its owner through the adapter. Without an adapter that Step fails and the timer stays in the World.

When `advance` runs due timers for a cutoff time, it rechecks each scheduled timer by `id` before running its Step: a timer cancelled, replaced, or removed via owner deletion by an earlier Step in the same `advance` is skipped, and a newly scheduled timer waits for the next `advance`.

- **World time:** a failed `step` with an explicit `at` rolls back the stored World time, while the running engine keeps that time for the next Step. `advance` persists the new World time before running due Steps, so it stays persisted even if a due Step fails.
- **Callbacks:** the `output` callback runs inside the Step's transaction before commit; if it throws, the Step rolls back and the engine keeps running. Post-commit hooks (`onStep` / `on_step`, `metadata`) run after commit; if one throws, the error propagates with the commit preserved.
- **Storage retries and stop semantics ([ADR 0006](../docs/adr/0006-retry-storage-without-repeating-a-step.md)):** transient storage retries belong to the Store backend inside `commit`, without repeating Host inputs, Systems, Scripts, or `output`. If `commit` still fails, or if a Step rolls back after consuming a reply to a previously committed Waiting input, the engine marks itself stopped (rejecting further `step` and `advance` calls) so the Host recovers by opening a fresh engine from the last committed World state. In the post-answer rollback case, the restored Waiting row stays in the World so restart reports it abandoned.

The NorthTalk adapter supplies the timer Capability and converts lists of Values to and from the stored argument text. An omitted argument list is stored as `[]`. Both adapters drive NorthTalk exclusively in manual mode with Fuel Slices disabled (`fuelSlice: 0` / `fuel_slice: 0`) while retaining per-Run limits.

- **Entity ID reuse:** when an entity is deleted and a replacement entity reuses its id, an existing Script Group never sees the replacement (even within an open Step): its Handle reads as gone, `resolve` / `named` / `find` / Elements omit it, and dispatching to that id on the existing Group fails until the Group is rebuilt from committed state. If the deletion and reuse roll back, the original Handle works again. A fresh adapter opened against committed state sees only the replacement.

The [Step cases](../corpus/steps) specify ordering, Waiting inputs, rollback and Script outcomes.
