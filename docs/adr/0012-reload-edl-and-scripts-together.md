# Reload EDL and Scripts together

A developer can move a gate and change the Script that opens it in one edit. If a suspended Run cannot continue under the new Script, moving the gate alone would leave the World running a combination the developer never submitted. For [#80](https://github.com/odogono/odgn-ecs/issues/80), a Host can submit EDL, Scripts or both, and the running session accepts or refuses the entire candidate.

## Why Reload has its own contract

[Composition](0011-compose-edl-before-allocating-entity-ids.md) checks sources without a World. A [Migration dry run](../../spec/edl.md#builds-and-migrations-are-all-or-nothing) can flush pending writes, invoke a pruning callback and spend Entity IDs even when it rolls back. Preflight needs to examine the live World and leave gameplay untouched. Build, Migration and dry run retain their existing behaviour.

Migration protects Play state a whole Component at a time. Reload compares the previous authored value, current value and candidate value for each property. Suppose a gate started at (10, 20), play moved it to (10, 30) and the author changed its starting position to (15, 20). Reload produces (15, 30). Each list or JSON property counts as one value.

Match named Entities by Definition name and explicit `was` renames. Preserve surviving Entity lifetimes. Allocation order and equal Component values cannot establish identity. The Host owns application-specific keys, validation and production Save compatibility. It decides when to watch files, present a preview, approve a change or restart.

## Remembering what the author supplied

When the gate moves to (15, 30), record (15, 20) as the new Authored baseline. Recording the merged position would make the next Reload mistake the player's y coordinate for an authored value. Preserve that distinction even when only the source of a value changes.

Reconcile Component presence too. If play removed the gate's lock, leaving the lock unchanged in EDL preserves its absence. Changing the authored lock while it is absent produces a conflict. Static and Play state Components follow the same Reload rules.

## Applying what the Host inspected

A ready Preflight produces an immutable Reload plan for that candidate and World. A successful application consumes the plan and invalidates earlier previews in the Reload session. The EDL hash alone cannot show whether play has moved the gate. Recheck the relevant assumptions immediately before application. If they changed, return `stale` so the Host can inspect a fresh plan. Silently substituting a new merge would defeat the Host's approval.

The Reload session retains the last successful Composition and the loaded Script sources. A saved World alone cannot identify anonymous declarations or recover symbolic References from stored numbers. A Host reopening the World can supply equivalent verified evidence. Require restart when evidence needed for a safe comparison is unavailable. The World file format stays unchanged.

Freeze the candidate sources and their resolved dependencies at Preflight. Refer to proposed Entities by Definition name until application allocates their IDs. Even a rolled-back allocation would change the next ID under [ADR 0008](0008-allocate-entity-ids-for-the-open-store.md).

## Commit and recovery

The Host gives application exclusive access through the active Writer. Finish fallible preparation in isolation, including preparing any replacement Script Group. Make the World changes in one outer transaction. Publish the prepared result only after confirmed commit and before gameplay can resume. A Store rollback cannot undo changes already made to a live Group.

Consider two idle Scripts changing while a third waits for an answer. Replacing the first Script in place leaves the Group partly updated if the second replacement fails. Restoring a copy of the Group can preserve the waiting Run's Delivery ID while leaving its caller waiting on the original Group. The Host must be able to abandon both replacements before commit or publish them together after confirmed commit without another fallible operation. The original caller must still receive the reply exactly once.

A confirmed rollback restores the playable session. Allocated IDs stay spent, so retry from a new Preflight. A backend can report failure after committing. When commit or rollback is uncertain, stop and recover from committed state under [ADR 0006](0006-retry-storage-without-repeating-a-step.md). Continuing with the old Group could run it against the new World.

## Keeping play intact

Preflight and application run between executions. Return `busy` during a Step, Frame, System or Pump, or with an open transaction, savepoint, Change Scope or pending write. A suspended Run alone does not make the session busy. Neither operation drives gameplay or flushes pending writes to reach this boundary.

Require evidence that every affected Active Run can continue. When compatibility is unknown or an edit is unsafe, give the Host a structured reason and leave the original World, Script Group and Runs usable. The Host can defer the edit, change it or explicitly restart.

The Host retains buffered input. Reload never consumes a queued answer or runs a Step to deliver it. After success or refusal, the Host can deliver the answer once to the continuing session.

## Preserving Script execution

[NorthTalk's Reload](https://github.com/odogono/odgn-talk/blob/f72b44b7961784d4b4867d463a06ea22f8e6175e/spec/10-save-and-restore.md#reload) discards a replaced Script's Runs even when it carries the Script Variables and keeps the mailbox. Replacing one handler can therefore strand a prompt in a different handler. Use the runtime's exact code identity, including ordered extensions and transitive Library imports. Require restart when replacement affects an Active Run until the runtime can guarantee continuity. An explicitly requested extension can add names without replacing existing code.

Compatibility also depends on where work will continue. A change to an Atom's bases can redirect a suspended handler's next `pass`. Check Message Paths, queued Deliveries, pending Requests, Host Operations and timer destinations even when Script text is unchanged. Never repeat an external effect to manufacture a missing reply.

Preflight leaves the live Trace and counters untouched. NorthTalk's [Save](https://github.com/odogono/odgn-talk/blob/f72b44b7961784d4b4867d463a06ea22f8e6175e/spec/10-save-and-restore.md#saving) advances the Trace save counter. Use verified existing checkpoints or supported read-only operations to obtain evidence. A checkpoint of the Group alone cannot establish that the Host's bindings and pending callbacks still match.

The [delivery plan](../plans/reload.md) separates read-only Preflight, EDL application and coordinated Script changes.
