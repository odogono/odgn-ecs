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
- Component Definitions (`def`) share their own namespace across composed files. Repeating a `def` name is `duplicate_definition`, even when both declarations are identical, pointing to the later block with the earlier one as a related location.
- Inside a `def` block, each column is written `<name>: <type>` followed by zero or more flags (`null`, `not null`, `is_unique`), an optional trailing `default <value>` (a JSON object or array for `json` columns, or a non-empty raw tail running to an unquoted `#`, line break, or `}`), and an optional `#` comment. Inside a raw default tail, a paired double-quoted run keeps `#` and `}` literal, while a lone `"` with no closing quote on the line is kept as a literal character (so unquoted defaults such as `5" wide` stay valid). Each column ends at a line break or the closing `}` (so `def p { x: int }` is valid, while a second column on the same line is not). Because `#` comments run to the end of the line, a `}` placed on the same line after `#` is part of the comment rather than the closing brace. Any token the column grammar does not recognise — including a second column on the same line, a misspelt flag, or `default` with no value — is a `syntax` error at the first character the parser cannot accept.
- An Override takes an identifier or quoted name and Component blocks. Match exactly one Entity's current Definition name. An Atom, a historical name in `was` or an absent name gives `missing_target`. Overrides cannot extend, rename or delete anything. They leave declaration order, Lineage and Entity allocation order intact.
- Apply Overrides after inheritance and the Entity's own assignments. Each may add Components or set properties. Omission preserves a property, an empty block asserts presence and `null` is a value. Replace a list or JSON value whole. A Script supplied by an Override belongs to the Entity. Resolve its path relative to the supplying file.
- Distinct Overrides can set different properties of the same Component. Assigning the same property twice across Overrides is `override_conflict`, even for equal values. Within an Atom, Entity or Override, repeated Component blocks and repeated property names give `duplicate_component` and `duplicate_property`.
- Component Provenance records each block in precedence order with its original assignments, declaration kind, name and location at the Component name. The last block wins for presence. An empty block such as `tag {}` has an origin even when there are no properties to trace.
- Each property's Provenance identifies the winner and retains the history of contributions in precedence order, including original values, declaration kinds, names and locations. A Reference in a contribution, including one nested in a collection, identifies the target whose Provenance explains an indirect change.

### Validation and diagnostics

Validate inheritance for all declarations, including unused Atoms. An absent base is `unknown_atom`. Check surviving References of every composed Entity, including anonymous Entities and those Migration might skip. A replaced Reference or an unused Atom value cannot invalidate the result. Paths resolve before defaults. A bare Reference stays symbolic until application.

Composition reports independent semantic errors together, ordered by source identifier, line, column and kind. Report a given kind only once at each source location. If several Entities inherit the same error, keep the first affected Entity in declaration order. Identify the original token with one-based lines and Unicode code point columns. Include the kind, explanation, affected name and property path where applicable, plus related locations for conflicts. Use `<input>` for an unnamed entry point. A syntax error stops reading the source and reports the source file (or `<input>` for an unnamed entry point), the one-based line and the one-based Unicode code point column of the first character the parser cannot accept, or the end of the input when the input ends too early; error message wording may differ between implementations. An include failure can also stop reading the source. A failed Composition gives no applicable result.

Source validation precedes the already-built check, flushing pending writes, defining Components, creating EDL records and allocating Entity IDs. Application checks schemas, defaults, types and Store constraints following [Store value checks](store.md#writing-and-reading-components): unknown properties fail, omitted properties take their declared default or `null`, explicit `null` bypasses defaults, and required (`not null`) properties that are omitted with no default, or set to `null`, fail. Both Build and Migration report any Store refusal as `store` and roll back. After accounting for renames and deletions, check the bare References needed by live and new Entities before allocating IDs. An Override of a deleted Entity still composes and Migration reports it as `missing`. The usual whole-Component rules for Play state apply.

## Preflight

[Preflight](../docs/adr/0012-reload-edl-and-scripts-together.md) checks a development candidate against one running World. [Shared cases](../corpus/edl/preflight.json) cover EDL previews. Only a ready plan can proceed to [EDL Reload](#edl-reload). Migration, its dry run and the World file format keep their existing rules.

The Host serialises Preflight with gameplay through the active Writer. Return `busy` before reading candidate files during a Step, Frame, System, Pump, transaction or savepoint. An open TypeScript Change Scope or pending write also makes Preflight busy. Suspended Runs alone do not. A preview leaves Entity allocation, stored data, schema, proxies, pending writes, the Change set, time, schedules, Runs, Trace and queued inputs untouched. It invokes no gameplay or pruning callbacks.

### Evidence and identity

The Host supplies the last successful Composition and the exact loaded Script sources by resolved path. Verify the EDL hash against the World and require the recorded authored history for surviving named Entities. Missing evidence requires restart. Report `missing_baseline` for a lost Component or saved dynamic default. Never substitute the current time for a lost value.

For the current opening, remember the original Build hash and whether it created anonymous Entities. Migration updates the stored EDL hash and skips anonymous Entities. If the Build and current hashes differ and either Composition contains anonymous Entities, require the Host's verified original Build Composition. This also covers a Migration that omitted the original anonymous declarations. Require that evidence after reopening or when the Build was inside an outer transaction. Return `missing_build` if required evidence is missing or inconsistent. Keep this information out of the World file.

Compose text once, including its dependencies, or accept a Composition directly. Freeze the candidate in the plan. Match named Entities by Definition name and explicit `was` rename. Preserve the live ID and lifetime. Competing claims to a name are invalid, including a rename to an occupied name. Use symbolic References to proposed creations, even inside collections. Never predict or reserve IDs. Keep deleted names `missing` even after ID reuse. A surviving bare Reference to a deleted target conflicts with play. Retain Entities omitted from the candidate as `gone`. Changes to anonymous Entities require restart.

### Reconciliation

Compare each property after inheritance, Overrides, Reference resolution and defaults. Use the last authored value saved in the World as the Authored baseline. For example, a gate started at (10, 20), play moved it to (10, 30) and the candidate says (15, 20). The preview gives (15, 30) and shows (15, 20) as the proposed Authored baseline.

- If all three values agree, report no change. If both sides made the same edit, report `agree`.
- If only the candidate changed, report `apply`. If only play changed, report `preserve`.
- If both changed differently, report `property_conflict`. Compare JSON structurally, ignoring key order and equivalent numeric spellings. Lists and JSON each count as one value.
- Where any version lacks the Component, compare the three whole blocks with absence distinct from an empty block. An edit against a removal or differing independent additions gives `component_conflict`. Apply the same rules to static and Play state Components.

### Validation and results

Check new Component Definitions in isolation, including unused defaults and declared Store column types. Changing an existing schema requires restart. Follow [Store value checks](store.md#writing-and-reading-components) for candidate data, including unknown properties, defaults, explicit null, required values, whole-number floats in `int` and `eid` properties, safe-integer bounds in `int`, `eid`, `json` and `array` properties, and `float` exemption. Reuse a saved dynamic default for an unchanged omission. Freeze newly required time defaults at Preflight in UTC with millisecond precision, keeping dates as calendar dates. When an older World recorded a filled fallback value for an omission, retain that recorded baseline. Report the difference in the projected Entity’s `changes` list with the baseline, live and candidate values. For example, a recorded and live zero with a candidate null gives an `apply` change. A ready plan has no refusal diagnostics.

Check References and uniqueness on the complete projection, including play-only and retained Entities. A swap of unique values is valid when the final values are unique. A duplicate within the candidate is invalid. A collision introduced by merging with play is a conflict. If uniqueness depends on an unknown future numeric ID, including one nested in JSON, require restart.

A Host may omit the adapter for an EDL-only World. A supplied adapter must expose its code revision through `reloadRevision` in TypeScript or `reload_revision/1` in Elixir. Return a safe integer that changes whenever the loaded code changes. Both Talk adapters provide this. A missing or invalid revision gives `restart_required` with `unsupported_adapter` at Preflight. A changed or unavailable revision makes an approved plan `stale`.

With a Talk adapter, `scripts` supplies replacements by resolved path. Expand a changed path to every recorded owner and every loaded Atom copy. Check the adapter belongs to this World, the Entity lifetimes still match and reviewing the supplied baseline against the Group would change no code. Use NorthTalk Batch Reload to review the replacements without reserving the Group, driving a Pump or saving it. Include the reviewed identities and variable changes in the plan. Require restart for missing owners, unavailable runtime evidence, any runtime refusal or warning, or changes to dispatch paths or exposed schema. In particular, do not discard a Run, remove a variable, or risk rerouting queued work. The Host is responsible for the application meaning of carried values.

A ready plan lists the resolved paths of replaced Scripts and Scripts owned by Entities with `apply` or `agree` changes and by their direct and transitive base Atoms. List each path once in recorded Script owner order. A value preserved from play alone does not affect a Script. This list tells the Host which Scripts can observe an authored edit. Preflight never reloads them.

After the busy check, return the first applicable outcome among `invalid`, `restart_required`, `conflict` and `ready`. Only `ready` gives a session-bound immutable plan. Report independent diagnostics in source, line, column and kind order, breaking ties by Definition name and path. Preserve distinct conflicts for each affected Entity even at one inherited source location. Include all three values for competing edits, distinguishing absence from explicit null, and supply candidate Provenance and related locations where available.

## EDL Reload

The Host approves a specific ready plan and serialises application with gameplay through the active Writer. Use the [Preflight](#preflight) busy conditions. Return `busy` without consuming approval while work is in progress. Never reread a source, reevaluate a default, flush a pending write or drive gameplay to apply the edit.

Bind approval to the session, open World and Writer. Immediately before writing, check the inspected assumptions again under exclusive access. Check the schema, Authored baseline, Entity lifetimes, relevant stored values, Definition names, Lineage, Script ownership and adapter code revision. Include retained rows in uniqueness checks. Check lifetimes for projected Entities and numeric Reference targets in the authored or merged values. Retain the identities and values of rows holding unique keys, including Definition names. Play may create, remove or replace unrelated Entities without invalidating approval when they hold no such keys. Independent non-unique edits on retained Entities may proceed. A changed assumption, replaced Writer, reopened World, Restore, Fork or superseded plan gives `stale`. A matching World ID and source hash alone are insufficient. Request a new preview instead of repeating reconciliation during application.

Use one outer transaction for new Component Definitions, Entity creation, the projected changes and EDL history. Allocate all new IDs before binding symbolic References, including nested ones. Preserve lifetimes through renames. Keep `gone` Entities and leave `missing` Entities absent, including when renaming a deleted name. Apply unique-value swaps as a unit. Write only Components with an `apply` change. Record the candidate's authored values separately from preserved play values, including `agree` changes. A change in Provenance alone updates the Composition without rewriting the live Component.

- On confirmed commit, publish the new session and refresh surviving TypeScript proxies in place before play resumes. Return `applied` with the candidate hash, actual IDs by projected Definition name, Entity decisions and changes with bound References, affected Script paths and a `noop` flag. An unchanged candidate that needs no authored or live updates succeeds as a no-op. Every success invalidates earlier plans for the opening, including copies held with an older session.
- Success contributes ordinary net changes to the existing Change set. Confirmed rollback restores the original Change set, schema, history and playable session. Return `failed` for a failed write with confirmed rollback. Allocated IDs stay spent. Retry from fresh Preflight.
- Return `recovery_required` when commit or rollback is uncertain, including a lost acknowledgement. Stop gameplay on this opening. The Host must recover from committed state before resuming.

### Script publication

[Shared Script cases](../corpus/reload/batch.json) exercise two idle replacements while another Script waits for input. Revalidate the approved batch and reserve the same Group before staging World writes. If the runtime review is stale, roll back without writing. Abort the reservation only after confirmed rollback. After confirmed commit, publish once before returning control to gameplay. Update the adapter’s source identities, future Atom copies and session sources. Script-only publication is a change even when the EDL hash stays the same.

After a lost commit or rollback acknowledgement, keep the reservation and buffered input. The adapter retains the attempt id for a NorthTalk query. A prepared status describes only the Group. It cannot determine the World outcome. Keep the Writer stopped and recover from committed state under [ADR 0006](../docs/adr/0006-retry-storage-without-repeating-a-step.md) before resuming.

[Shared application cases](../corpus/edl/reload.json) cover the merge and identity rules. Reload keeps the same Script Group and leaves pending Requests, clocks, schedules and buffered input alone. The Host retains responsibility for delivering input once. An edit that could redirect a suspended `pass` still requires restart.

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
