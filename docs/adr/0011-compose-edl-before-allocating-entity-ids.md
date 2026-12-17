# Compose EDL before allocating Entity IDs

Tools need to compare generated EDL with authored changes without opening a World. For [#78](https://github.com/odogono/odgn-ecs/issues/78), we chose a public Composition operation that retains source origins and keeps Entity References symbolic. A Build or Migration consumes the same result a Host can inspect. Source origins stay outside the World.

## Identity

An Override changes a single Entity by its exact Definition name. The Host can derive that name from a stable application key and validate the key in its own data. EDL needs no knowledge of the application's schema.

```edl
# generated.edl
atom gate { position { x: 0 y: 0 } }
entity gate_42 : gate { position { x: 10 } }
entity marker { position { x: $gate_42.position.x } }
```

```edl
# world.edl
include "generated.edl"
override gate_42 { position { x: 15 } }
override gate_42 { position { y: 20 } }
```

The result has one gate at (15, 20). Override targets accept the same quoted names and identifiers as Entity declarations. The syntax of References stays unchanged.

Entity names, Atom names and Override targets must be non-empty when supplied. Before Composition, TypeScript treated `entity "" {}` as anonymous and Elixir treated it as named. Both languages reject it now. Write `entity {}` for an anonymous Entity.

Only the current Definition name matches. After `entity north_gate was gate_42 {}`, an Override of `gate_42` has a missing target. The diagnostic can point to the rename. The old name belongs to Migration history.

Atoms and named Entities share one namespace across all included files. Repeating a name in an ordinary declaration is an error. Treating a second declaration as a change would hide accidental duplicates. An Override can target only a named Entity. It cannot change an Atom or Component Definition, rename an Entity or delete it. Ordinary Atom extension keeps its existing precedence.

## Independent edits

An author can move a gate while another changes its Script. Include order should never decide whose edit survives. Composition collects declarations before matching Overrides, so an Override may precede its target. The original Entity declaration still determines its position for ID allocation and Script ownership.

An Override supplies Component properties after Atom inheritance and the Entity's own assignments. Multiple Overrides may contribute to a Component. Two Overrides assigning the same property conflict even if their values agree, because later edits could make the assignments diverge. A list or JSON value counts as one property.

An Override can add a Component or property. An empty Component asserts presence and leaves existing properties alone. Omission preserves a value, and explicit `null` is subject to the usual schema checks. There is no removal operation. An Override supplying a Script makes the Entity its owner, with the path relative to the file supplying it.

## References

Resolve surviving References against the composed values before defaults. If an Override changes `gate_42.position.x` from 10 to 15, a marker reading `$gate_42.position.x` sees 15. Assigning that Reference to `gate_42.position.x` itself is circular.

A replaced Reference remains available as source evidence. It cannot invalidate the composed result. For example, replacing `$missing` with a valid `$hall` succeeds even though composing the original input alone would report an unknown Reference.

## Inspection and comparison

The Host chooses the entry points for two independent Compositions. One can contain just generated EDL, while the other includes it alongside authored additions and Overrides. Ignoring Overrides alone would leave the additions in the comparison.

Each result is immutable and reusable. A Build or Migration uses the inspected result and its source hash even if an included file has changed since Composition. The existing text entry points compose internally.

Provenance identifies the winning assignment and retains every contribution in precedence order with its original value and source location. A tool can follow each Reference, including one inside a list or map, to the property that supplied its value. This explains how the marker moved even though its own declaration stayed the same.

## Diagnostics

Repeated Component blocks within one Atom, Entity or Override and repeated property names within a block are errors. Keeping each assignment until validation lets a diagnostic identify both sites.

Report independent errors together in deterministic order. Each diagnostic carries a stable code, an explanation and its original source identifier, line and column. Point to the offending token where possible. Lines and columns start at one, and columns count Unicode code points. Include the Definition name, property path and related locations where applicable. Suppress errors caused solely by earlier failures. A failed Composition yields no result that a Build or Migration can apply.

## Where validation happens

Composition checks declarations, inheritance, Overrides and surviving References, including paths and cycles. It checks every Entity, including anonymous Entities and those a Migration may skip. Missing Atom bases and inheritance cycles are always errors. A Reference inside an Atom needs resolving only where it contributes to an Entity.

A Build checks whether the World is already built only after Composition succeeds. Invalid source therefore produces the same diagnostics whether the Host inspects it independently or submits it to a Build on an existing World. Valid source on an already built World still yields `already_built`.

The Host may supply Component Definitions outside EDL. Build and Migration apply defaults and check Component schemas, types and Store constraints. Application-specific validation belongs to the Host.

After Composition succeeds, normal pending writes can flush. Migration matches names against the World, accounting for renames and deletions, and checks required live Reference targets before allocating new IDs. If play deleted the gate, its Override remains valid and Migration reports the gate as `missing`. The marker can still read 15 from the source. A live Entity needing the gate's ID through `$gate_42` would fail with `unknown_reference`.

Migration preserves Play state a whole Component at a time. If play moved a gate from (10, 20) to (10, 30), an Override changing only the authored x coordinate to 15 leaves the gate at (10, 30). Reconciliation of individual properties belongs to [#80](https://github.com/odogono/odgn-ecs/issues/80).

## Consequences

Every entry point that builds or migrates from text composes before flushing pending writes, defining Components, creating EDL records or allocating Entity IDs, even when the input has no Overrides. A dry run cannot provide this guarantee because it allocates IDs and rolls back.

In the [rollback case](../../corpus/edl/rollback.json) where the second Entity refers to `$nope`, a corrected Build on a fresh Store receives ID 1. Previously it received ID 3. A failure after allocation still spends those IDs under [ADR 0008](0008-allocate-entity-ids-for-the-open-store.md).

The [EDL rules](../../spec/edl.md) and [shared cases](../../corpus/edl/composition.json) cover these decisions in both languages under [ADR 0001](0001-shared-behaviour-changes-every-implementation-in-one-pr.md).
