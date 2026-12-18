# Allocate Entity IDs for the lifetime of an open Store

A live Script Group can retire a Handle even when the creation of its Entity rolls back. Allocating the largest live Entity ID plus one can then give every retry the same retired ID ([#71](https://github.com/odogono/odgn-ecs/issues/71)). As with timer IDs, each open Store automatically allocates strictly increasing Entity IDs, including across deletions and rollbacks, whether or not a Script Group is present.

## Allocation rules

On opening a Store, start the counter at the largest live Entity ID, or zero if there are no Entities. Each successful automatic creation takes the next integer. If that would exceed 9,007,199,254,740,991, both implementations fail with `invalid_value` without creating an Entity or filling a gap.

Deletion, savepoint rollback and transaction rollback never lower the counter. If a savepoint creates 22 and 23 and rolls back, the next creation gets 24 even if neither Entity had a Handle.

Explicit imports, Restore and Fork preserve supplied IDs. Each successfully inserted ID raises the counter if it exceeds the previous maximum, even if the enclosing operation later rolls back. As with [timer IDs](../../spec/store.md#moving-a-world-between-backends), a counter alone does not prevent a destination from being an Empty World.

For example, consider three independent operations on an empty destination that previously allocated through 100.

| Operation                                  | Next automatic Entity ID |
| ------------------------------------------ | ------------------------ |
| Restore Entities 1–20                      | 101                      |
| Fork Entities 1–200                        | 201                      |
| Insert Entity 500 explicitly and roll back | 501                      |

## Consequences

Automatic creation can get a fresh Handle while unrelated Waiting inputs continue. Explicitly inserting a replacement under a retired ID still leaves it invisible to that live [Script Group](../../spec/engine.md#entity-lifetime-in-a-script-group). Rebuilding the Script Group does not reset allocation.

Closing the Store ends the guarantee. If a Host deletes Entities 91–100 from a World containing 1–100, the next creation gets 101 while the Store stays open, or 91 if the Host closes and reopens it first. Hosts must still revalidate external IDs. The World file format stays unchanged.

## Considered options

- Persisting the greatest ID ever allocated would extend the guarantee across restarts. Recording even rolled-back creations durably would require writes that survive the rollback.
- Persisting only the largest committed ID could prevent reuse after committed deletions without writing outside a transaction. That would add state to the World file and require rules for upgrades, Restore and Fork. It would still leave Hosts responsible for IDs exposed before rollback or after restoring an older backup. The live Script Group needs protection only while its Store is open, so we chose that boundary.
- Giving each replacement a distinct NorthTalk object ID would preserve the old allocation rule. It would also require Scripts, Message Paths and queued work to distinguish successive Entities with the same number, while a saved number alone would remain ambiguous.

## Addendum: advancing the allocation floor on checkpoint restore

When a Host reopens a Store from durable storage and restores a Script Group checkpoint ([ADR 0013](0013-host-controlled-resumable-script-execution.md)), the reopened Store only sees live Entity IDs and would otherwise allocate IDs that the restored Script Group already retired. To keep the World file format unchanged while preserving the monotonic allocation guarantee for the restored Script Group, every Store backend also supports `advanceEntityIdFloor(store, minId)` / `OdgnEcs.Store.advance_entity_id_floor(world, min_id)`, which raises the open Store's counter to at least `minId` (never lowering it, creating no Entity, emitting no Change set entry, and surviving rollback).
