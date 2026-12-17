# EDL

EDL describes a World in text. A Build makes a World from it once, and a Migration brings a World up to date with changed text while keeping what play did ([Hero World ADRs 0004–0008](https://github.com/odogono/hero-world/tree/11d23159c8c2eb1efe4df7e713d2192ec3879844/docs/adr)). The cases in [`corpus/edl`](../corpus/edl) are the rules both implementations run. This chapter records the rules that cases settle only by example.

## Composition

[Composition](../docs/adr/0011-compose-edl-before-allocating-entity-ids.md) produces an immutable description of the input without a World. The Host can inspect it, Build or Migrate from it repeatedly without rereading files, or compose a generated entry point independently to compare values before authored additions and Overrides. Text entry points compose internally. The result retains the source hash and origin information. Provenance stays outside the World.

```edl
# generated.edl
atom gate { position { x: 0 y: 0 } }
entity gate_42 : gate { position { x: 10 } }
entity marker { position { x: $gate_42.position.x } }
```

```edl
# main.edl
override gate_42 { position { x: 15 } }
include "generated.edl"
override gate_42 { position { y: 20 } }
```

The one gate has position (15, 20). The marker reads 15. The [shared cases](../corpus/edl/composition.json) check the position, the marker and the source history of both.

- Collect declarations across includes before matching Overrides. Atoms and named Entities share one namespace. Repeating a name is `duplicate_name`. Explicit names must be non-empty (`empty_name`). An empty name never binds an Override to an Entity. An anonymous Entity is written `entity {}`.
- An Override takes an identifier or quoted name and Component blocks. Match exactly one Entity's current Definition name. An Atom, a historical name in `was` or an absent name gives `missing_target`. Overrides cannot extend, rename or delete anything. They leave declaration order, Lineage and Entity allocation order intact.
- Apply Overrides after inheritance and the Entity's own assignments. Each may add Components or set properties. Omission preserves a property, an empty block asserts presence and `null` is a value. Replace a list or JSON value whole. A Script supplied by an Override belongs to the Entity. Resolve its path relative to the supplying file.
- Distinct Overrides can set different properties of the same Component. Assigning the same property twice across Overrides is `override_conflict`, even for equal values. Within an Atom, Entity or Override, repeated Component blocks and repeated property names give `duplicate_component` and `duplicate_property`.
- Component Provenance records each block in precedence order with its original assignments, declaration kind, name and location at the Component name. The last block wins for presence. An empty block such as `tag {}` has an origin even when there are no properties to trace.
- Each property's Provenance identifies the winner and retains the history of contributions in precedence order, including original values, declaration kinds, names and locations. A Reference in a contribution, including one nested in a collection, identifies the target whose Provenance explains an indirect change.

### Validation and diagnostics

Validate inheritance for all declarations, including unused Atoms. An absent base is `unknown_atom`. Check surviving References of every composed Entity, including anonymous Entities and those Migration might skip. A replaced Reference or an unused Atom value cannot invalidate the result. Paths resolve before defaults. A bare Reference stays symbolic until application.

Composition reports independent semantic errors together, ordered by source identifier, line, column and kind. Report a given kind only once at each source location. If several Entities inherit the same error, keep the first affected Entity in declaration order. Identify the original token with one-based lines and Unicode code point columns. Include the kind, explanation, affected name and property path where applicable, plus related locations for conflicts. Use `<input>` for an unnamed entry point. A parse or include failure can stop reading the source. A failed Composition gives no applicable result.

Source validation precedes the already-built check, flushing pending writes, defining Components, creating EDL records and allocating Entity IDs. Application checks schemas, defaults, types and Store constraints. After accounting for renames and deletions, check the bare References needed by live and new Entities before allocating IDs. An Override of a deleted Entity still composes and Migration reports it as `missing`. The usual whole-Component rules for Play state apply.

## References

**A Reference is a bare `$name`.** It may be followed by a path: `$name.component.property`, with integer steps into lists, such as `$b.stats.tags.1`.

- **`$name` is the entity's id,** wherever that entity is defined in the text, before or after.
- **A path is the value the EDL gives,** after Atom inheritance and Overrides and before defaults are applied. A value that is itself a Reference resolves through it, as does every Reference in a list or map the path leads to. A path can't step into a Reference: `$b.shape.x.path`, where `x` is `$c`, is `missing_property`.
- **These fail the Build or Migration:**
  - a name no entity has, an atom's name, or a bare `$name` whose entity was deleted in play: `unknown_reference` (a path such as `$name.component.property` still resolves from the EDL source);
  - a component the entity isn't given: `missing_component`;
  - a property it isn't given, or a step through null, a numeric step into a map or a step past the end of a list: `missing_property`;
  - Reference values that lead in a circle: `circular`.

**A quoted string is text, always.** `"$name"`, `'$name'`, `"$5"` and `"$"` are strings, as is `"$name"` inside a list or map. Only the bare token is a Reference.

## Inheritance

- **Atoms only:** an atom or entity lists the atoms it extends: `entity gate : portal heavy {}`. Extending an entity is `invalid_extend`. Atoms that extend each other in a circle are `circular`.
- **Merging:** components merge property by property. Later bases win over earlier ones, and the definition's own properties win last. A `json` property's value is replaced whole.
- **Lineage and Scripts:** each atom's and live entity's bases and Script ownership are kept through the Store. Deleted entities are excluded from live Lineage and Script owner lookups, and reusing a deleted entity's id clears any previous entity-specific EDL records. Script owners are listed in declaration order: current atoms first, then current entities in EDL declaration order, then surviving unmentioned entity owners in their previous relative order.

## Includes

- **In place:** `include "file.edl"` puts the file's definitions where the line stands.
- **Paths:**
  - a relative path resolves against the including file;
  - `include "root:path"` resolves against a named root the Host configures, for a root name of two characters or more;
  - an absolute path is used as it is.
- **Each file is read once,** so a repeated include, or a circle of them, adds nothing.
- **The EDL's hash** covers every included file. A change to one is a change to the EDL, and needs a Migration.
- **A failed include:** a file that can't be read, or a root that isn't configured, is `include`.

## Builds and Migrations are all or nothing

A Build or Migration runs in one savepoint. If it fails for any reason, the World is left exactly as it was:

- its entities and components;
- its Definition names, saved values, Lineage and hash;
- the components its `def` blocks defined.

A Build that failed can run again, and a corrected Migration runs after a failed one. A dry run makes the whole Migration, then rolls back its World changes. As in a failed Build or Migration, [Entity IDs allocated during the run](store.md#entities) remain spent in the open Store. Its plan, or its error, is the real Migration's, and `prune` is called inside it. Source errors spend no Entity IDs. A TypeScript World flushes pending writes after Composition succeeds and before applying a Migration. Those writes survive an application failure. An open Change Scope's writes stay pending, and proxies taken before the Migration keep working.

## What a Migration keeps

For each component the new text gives a named entity:

| The World holds                             | The Migration                    |
| ------------------------------------------- | -------------------------------- |
| no such component                           | adds it (`added`)                |
| what the text now says                      | leaves it                        |
| what the EDL last set, saved in `edl_value` | sets it (`changed`)              |
| anything else                               | keeps it, and lists it in `kept` |
| no saved value: a static component          | sets it                          |
| no saved value: a Play state component      | keeps it                         |

The saved value and the World's are compared as JSON values, not text. Key order doesn't count, and nor does `2` against `2.0`. A static component the text no longer gives is removed, and a Play state one stays. Entities without a Definition name are never touched, and only a Build makes the text's unnamed entities.

**Names:**

- **Renamed:** `entity b was a` keeps `a`'s entity under the new name. If play deleted `a`, the historical name moves to `b` and `b` is reported as both `renamed` and `missing`. If the text still defines `a`, that is `invalid_rename`.
- **Gone from the text:** reported in `gone`, and taken out of play only by `prune`, which also forgets the name. Live ownership is checked before each `prune` callback, so names already deleted in play or cascade-deleted by an earlier callback are forgotten without invoking `prune`.
- **Deleted in play:** reported in `missing`, and never made again, even if a later entity created during play reuses the deleted entity's id.

[`discrepancies.md`](discrepancies.md#edl) lists where the two implementations still differ.
