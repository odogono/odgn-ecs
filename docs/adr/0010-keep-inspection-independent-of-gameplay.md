# Keep inspection independent of gameplay

A Host can open developer tools while a World is running ([#79](https://github.com/odogono/odgn-ecs/issues/79)). The engine discards the Store's Change set before running a Step's input so the Step excludes earlier writes. It takes the Change set after commit and discards it after rolling back a failed Step. The TypeScript Frame loop can also discard it periodically. Polling can therefore miss changes, and taking the Change set would consume changes the Host expects to receive.

**Inspection reads the current World. An optional Recording keeps its own history.** Both return detached data. Opening, reading or closing either leaves gameplay, the Store's Change set, pending writes, schedules and clocks untouched. This decision describes the target behaviour for TypeScript and Elixir under [ADR 0001](0001-shared-behaviour-changes-every-implementation-in-one-pr.md).

## Reading the World

Read the World and attach recorders through the active Writer between executions. Return `busy` while a Step, Frame, System or NorthTalk Pump is running, or while any Store transaction or savepoint is open. This includes a Step awaiting a Host result. An inspector cannot see half a transaction or re-enter a Pump. Pending TypeScript writes alone leave inspection available.

The Host can see the Store's Change set without taking it. TypeScript World inspection also shows pending writes separately from stored values. For example, marking a room for deletion hides it from World queries while an occupant can still refer to it. Show the target as pending deletion. Only a successful flush can establish the effect of the deletion.

Follow declared References in both directions by Component Definition and property. Ordinary numbers and IDs embedded in JSON carry no such meaning. Read schedules without arming Systems. An armed System has a recorded time even if it has never executed.

An explicit import can replace an Entity under the same ID even while the Store stays open ([ADR 0008](0008-allocate-entity-ids-for-the-open-store.md)). Include an opaque identifier for the Entity lifetime alongside the Entity ID in inspection results and Recordings. This lets a Host recognise that a historical Reference or Receiver belongs to a previous Entity. Persistent IDs and the World file format stay unchanged.

## Recording changes and executions

Each Recording starts with its own baseline. Suppose the Host adds a Component with health 100 in one standalone Store write, attaches a recorder and changes health to 50 in a second write. With no intervening Step, take or discard, the Store's Change set reports `added` with health 50. The Recording reports `changed` with health 50. Taking or discarding the Store's Change set never resets the recorder's baseline.

Record net Component changes at each successful outer commit, including release of an outermost savepoint. Each standalone atomic Store write has its own boundary. Inner releases remain subject to outer rollback. Rolled-back work contributes no Component changes.

Keep execution outcome separate from transaction outcome. A direct System can write successfully and then throw outside a transaction. Conversely, a System can return successfully before its Step rolls back. Retain failed attempts and report an unknown outcome when storage cannot confirm a commit ([ADR 0006](0006-retry-storage-without-repeating-a-step.md)).

Link execution and transaction outcome records with temporary identifiers. If a System returns inside a savepoint that rolls back, a later outer commit cannot turn that execution into committed work. Bound the bookkeeping for unresolved outcomes too. Resolving a transaction never brings back an evicted record.

Record direct and engine-driven Systems and TypeScript Frame Systems in execution order. Include name, elapsed wall-clock duration, enclosing Step or Frame and matched Entity count where available. Capture a bounded list of matched Entity IDs only when the Host opts in. Two Systems can write the same Component before one flush, so the Recording correlates their executions with the resulting changes without assigning individual writes to either System.

Label the time source on reads and records. Engine World time and Frame time can differ, and a direct System uses its caller's time units. A rolled-back Frame can retry at exactly the same time. Order records by sequence number.

In TypeScript, measure a direct System until its callback returns or throws. Flag an asynchronous result only when safe to detect. Return the original Promise unchanged and leave rejection handling to the caller. The engine already awaits its input, so it can also report the awaited outcome.

## Keeping recording bounded and independent

The Host pulls records after a sequence number. This keeps arbitrary observer callbacks out of execution. Several recorders can coexist. Detaching stops collection immediately and leaves the retained history readable. Recordings stay outside the World and its saved state.

Closing the Store or successfully replacing its World through Restore or Fork detaches its recorders. A failed replacement leaves them attached. An internal recording failure stops only the affected recorder. Preserve its available history and expose a diagnostic status. Gameplay keeps its original result or exception.

The Host limits both record count and payload size. One Component can contain arbitrarily large JSON. Evict the oldest records first, count dropped records and retain an identifiable summary when a record is too large. Mark omitted details explicitly so a partial value can never pass for the original. Use the resulting Component value by default, as a Change set does. Capturing the previous value adds work and is opt-in.

## Identifying Active Runs

EDL declarations, loaded Scripts and Active Runs answer different questions. A Host opening the inspector must see Runs already suspended. A nested send can reach a different Receiver from the original Delivery, even when both Entities share an Atom's Script.

Require a read-only NorthTalk query in both languages for each Active Run's identity, Script, status and actual target. Use that target to identify the Receiver. A Service Script has a service identity and no Entity Receiver. The [Owner](../../GLOSSARY.md) of an Atom's Script still stands for the Atom.

Keep Script inspection in the optional adapters so Hosts can inspect Worlds and record Systems without installing NorthTalk. The [delivery plan](../plans/inspection.md) covers the public interfaces, upstream dependency and verification.
