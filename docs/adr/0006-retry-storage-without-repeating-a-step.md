# Retry storage without repeating a Step

A System can send a Delivery, a Script can answer a Request and a Host callback can send a message outside the World. Running the Step again to recover from a storage failure could repeat any of that work.

Under [ADR 0005](0005-the-store-backend-contract-is-synchronous-and-checks-before-the-backend.md), the storage backend stages changes inside the Store's transaction boundaries. Only the backend may retry storage work, and only when it can safely apply the same changes without invoking application code again. SQLite can use its own transactions. Other backends can choose how to stage their writes.

## Keeping a Segment isolated

Rolling back a Script Segment discards its World changes and keeps earlier work in the Step. This includes scheduling or cancelling timers and writing transactional output, whatever order the Script issued the calls in. The enclosing Step still decides whether any of that earlier work commits.

This is a target guarantee for [#25](https://github.com/odogono/odgn-ecs/issues/25). NorthTalk 0.7.0 opens the adapter's savepoint on the first Segment-bound operation. A Script that schedules a timer before changing a Component can therefore leave the timer behind on rollback. [NorthTalk #2556](https://github.com/odogono/odgn-talk/issues/2556) proposes letting timer and output operations join the same Segment coordinator while preserving existing Script syntax.

The ECS adapters must drive NorthTalk manually, with exclusive control of its pump and fuel slicing disabled. Preemption can leave a Segment's savepoint open while another Script runs. Rolling back the first Segment could then undo the second Script's work. Giving up that scheduling flexibility keeps the savepoints properly nested. Per-Run fuel limits still apply.

## When the engine can continue

An ordinary input failure rolls back the whole Step. The engine can continue when the live Runs still agree with the restored World. A Request that was waiting before the Step and remains unanswered can still receive its reply.

The Host's output callback runs inside the Step, so its failure also rolls back the Step. Once the commit succeeds, a failure while collecting or reporting the result propagates to the Host. The engine must preserve the commit and must never try to roll it back.

## When the engine must stop

If the backend cannot complete or confirm the commit, the engine stops processing inputs and reports the failure. It cannot assume the Step rolled back or publish a successful result. The Host must recover from committed World state with a fresh engine and, if present, a fresh adapter.

The same recovery is necessary if a Step rolls back after consuming the answer to a previously committed Waiting input. The adapter has released the reply and cannot rewind the Run. Keep the Waiting input in the World so the restarted Host can report it abandoned. Deleting it after rollback would silently lose the input.

The Host remains responsible for external effects. Resubmitting a Step after losing its acknowledgement is a separate decision covered by [Step receipts in ADR 0004](0004-separate-worlds-from-storage-backends.md#retrying-a-step).
