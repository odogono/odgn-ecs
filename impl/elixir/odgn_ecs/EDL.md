# OdgnEdl

The `odgn_ecs` package includes the Entity Definition Language. `OdgnEdl` parses atoms, entities, component definitions and references and builds a World from them.

```elixir
{:ok, [%OdgnEdl.Atom{}, %OdgnEdl.Entity{}]} =
  OdgnEdl.parse("""
  atom chest { container { capacity: 50 } }
  entity lockable_chest: chest { lockable { key: $brass_key } }
  """)
```

## Preflight

Between executions, inspect an EDL edit without changing the World.

```elixir
{:ok, original} = OdgnEdl.compose("def p { x: int }\nentity gate { p { x: 10 } }")
{:ok, world} = OdgnEcs.open()
{:ok, world} = OdgnEdl.build(world, original)
session = OdgnEcs.Reload.new(world, composition: original)
{:ready, plan} = OdgnEcs.Reload.preflight(session, %{edl: "entity gate { p { x: 15 } }"})
[gate] = plan.entities
15 = gate.components["p"]["x"]
10 = OdgnEcs.components(world, gate.eid)["p"]["x"]
```

Supply text with optional `:options` for includes, or a Composition. Supply the verified original `:build_composition` after reopening, after a Build inside an outer transaction, or when Migration changed the source and either Composition includes anonymous Entities. For a World with Scripts, supply `:adapter` and verified `:script_sources` by resolved path when starting the session. [Preflight](../../../spec/edl.md#preflight) returns `{:ready, plan}` or `{reason, diagnostics}` with `:busy`, `:invalid`, `:restart_required` or `:conflict`. The plan’s `:affected_scripts` lists resolved paths for replacements, edited Entities and their base Atoms. With the Talk adapter, pass `scripts: %{"gate.talk" => new_source}` alongside `:edl` or on its own. Check `plan.script_review.changes` when `plan.script_review` is present. A replacement affecting an Active Run or raising a compatibility warning requires restart. The preview never spends Entity IDs or writes to the World.

A custom adapter must implement `reload_revision/1` and return a safe integer that changes with its loaded code. Otherwise Preflight returns `:restart_required` with `:unsupported_adapter`. The Talk adapter already implements this function. Omit the adapter for an EDL-only World.

## Applying a Reload plan

After approving a ready plan, give the operation exclusive access through the active Writer.

```elixir
{:applied, next, report} = OdgnEcs.Reload.apply(session, plan)
15 = OdgnEcs.get(next.world, report.ids["gate"], "p")["x"]
```

Continue with `next`. The report includes `:ids` by projected Definition name, `:entities` with changes and resolved IDs, `:affected_scripts`, `:hash` and `:noop`. A successful no-op also supersedes earlier previews, including plans held with a copy of the previous session.

Handle `{:busy, []}` by retrying between executions. Obtain a new preview after `{:stale, reason}` or `{:failed, reason}`. A rolled-back write can spend Entity IDs. On `{:recovery_required, reason}`, stop and recover from committed state. Use `OdgnEcsTalk.reload_attempt_id(talk)` to identify an outstanding NorthTalk reservation. The reservation alone cannot determine whether the World committed. See [EDL Reload](../../../spec/edl.md#edl-reload).

## Composition and Overrides

`OdgnEdl.compose/2` checks source without a World. It accepts the same paths and roots as `OdgnEdl.read/2`. Keep the result to apply exactly what you inspected, even when the included files change. `build/3`, `migrate/3`, `load/3` and `changed?/3` all accept it in place of source text.

```elixir
generated = "def position { x: int }\nentity gate { position { x: 10 } }"
{:ok, baseline} = OdgnEdl.compose(generated)
{:ok, edited} = OdgnEdl.compose(generated <> "\noverride gate { position { x: 15 } }")
[gate] = edited.entities
15 = gate.components["position"]["x"]
:override = gate.component_provenance["position"].winner.kind
[10, 15] = Enum.map(gate.provenance["position"]["x"].history, & &1.value)

{:ok, world} = OdgnEcs.open()
{:ok, world} = OdgnEdl.build(world, baseline)
{:ok, world, _plan} = OdgnEdl.migrate(world, edited)
```

Use `component_provenance` to trace the blocks that supplied a Component. Even an empty block such as `tag {}` records its location. It leaves inherited properties and their `provenance` intact.

A named Entity can have several Overrides assigning distinct properties. Competing assignments conflict even for equal values. Provenance records the winner and all original assignments with locations. Follow `%OdgnEdl.Ref{}` values to inspect indirect changes. Bare References bind to Entity IDs during application.

Each `def` block name must be unique across composed files. Repeating a `def` name — even with identical columns — fails Composition with `:duplicate_definition`, pointing to the later block and including the earlier block in `related`.

On failure, `{:error, %OdgnEdl.Error{}}` reports the first error and its `diagnostics` list contains the ordered source errors with related locations. See the [shared rules](../../../spec/edl.md#composition).

## Building a World

`OdgnEdl.load/3` builds an empty World from EDL, or resumes one already built from the same EDL: a World is built once, then resumed ([Hero World ADR 0004](https://github.com/odogono/hero-world/blob/11d23159c8c2eb1efe4df7e713d2192ec3879844/docs/adr/0004-the-world-is-built-once-then-resumed.md)). A World whose EDL has changed is a `:migration_needed` error until `OdgnEdl.migrate/3` brings it up to date.

```elixir
{:ok, world} = OdgnEcs.open("world.db")
{:ok, world, :built} = OdgnEdl.load(world, File.read!("main.edl"), path: "main.edl")
```

A Build ([Hero World ADR 0007](https://github.com/odogono/hero-world/blob/11d23159c8c2eb1efe4df7e713d2192ec3879844/docs/adr/0007-a-build-is-a-migration-from-an-empty-world.md)):

- Defines the `def` components.
- Allocates the Entities in declaration order before binding symbolic References to IDs.
- Uses the composed values from Atoms, the Entity's own Components and explicit Overrides.
- Records Lineage, Script owners, Definition names and the values the EDL set, which a later Migration compares play against ([Hero World ADR 0008](https://github.com/odogono/hero-world/blob/11d23159c8c2eb1efe4df7e713d2192ec3879844/docs/adr/0008-a-migration-keeps-any-component-changed-since-the-edl-set-it.md)).

It runs in one savepoint, so any error — including Store value refusals such as unknown properties, invalid types, whole numbers outside `±9,007,199,254,740,991` in `int`, `eid`, `json`, or `array` properties, or omitted/`nil` required properties (`{:error, %OdgnEdl.Error{kind: :ecs}}`) — leaves the World as it was. Whole-number floats such as `2.0` are accepted in `int` and `eid` properties and stored as integers; `float` properties accept any finite number. `OdgnEdl.entity_named/2`, `entity_lineage/2`, `atom_lineage/2`, `script_owners/1` and `definition_names/1` read what it recorded.

Lineage is the atoms a definition directly extends, in order. Linearizing them into a Message Path is left to the Script host.

## Migrating a World

`OdgnEdl.migrate/3` brings a World up to date with a changed EDL, keeping its players, Play state and time ([Hero World ADR 0005](https://github.com/odogono/hero-world/blob/11d23159c8c2eb1efe4df7e713d2192ec3879844/docs/adr/0005-a-changed-edl-migrates-a-world-keeping-play-state.md)). It is a port of [`migrate.ts`](../../ts/ecs/src/edl/migrate.ts), and a Build is the same engine run on an empty World.

```elixir
{:ok, world, %OdgnEdl.Plan{} = plan} = OdgnEdl.migrate(world, File.read!("main.edl"), dry_run: true)
```

- **New definitions** are made, and **gone ones** are listed in the plan's `gone`. The `:prune` option takes them out of play, and their Definition names are then forgotten.
- **Components:** each component the EDL sets differently is set again only where the World still holds what the EDL last set ([Hero World ADR 0008](https://github.com/odogono/hero-world/blob/11d23159c8c2eb1efe4df7e713d2192ec3879844/docs/adr/0008-a-migration-keeps-any-component-changed-since-the-edl-set-it.md)). One play changed since is kept and listed in `kept`. A static component the EDL no longer sets is removed, and a Play state one stays ([Hero World ADR 0006](https://github.com/odogono/hero-world/blob/11d23159c8c2eb1efe4df7e713d2192ec3879844/docs/adr/0006-a-migration-sets-play-state-play-never-changed.md)).
- **Renames:** `entity b was a` renames `a`, keeping its id and state.
- **What it never touches:** entities with no Definition name, such as those made in play.
- **`def` blocks** change their components as `OdgnEcs.define/2` allows.
- **One savepoint:** an error (including a Store refusal on an existing or new Component, returned as `{:error, %OdgnEdl.Error{kind: :ecs}}`), a `:dry_run`, or a `:finish` callback returning an error rolls the whole Migration back.

## How the parser differs from the TypeScript parser

The grammar is a rule-by-rule port of [`edl.peggy`](../../ts/ecs/src/edl/edl.peggy) to NimbleParsec. The language it accepts is the same, but what it returns differs:

- **Definitions are structs:** `OdgnEdl.Atom`, `OdgnEdl.Entity`, `OdgnEdl.Override`, `OdgnEdl.ComponentDef` and `OdgnEdl.Column`.
- **References are `OdgnEdl.Ref` structs, not strings:** `$parent.items.1` parses to `%Ref{name: "parent", path: ["items", 1]}`.
- **Property names are kept as written:** they are not camelCased, so `is_closed` stays `is_closed`.
- **Errors are values:** `parse/1` and `read/2` return `{:error, %OdgnEdl.Error{}}` (and `parse!/1` raises it) placed at the source file (`"<input>"` when unnamed), the 1-based line and the 1-based Unicode code point column of the first character the parser cannot accept, or at the end of the input when the input ends too early, matching TypeScript (message wording may differ). Inside `def` blocks, columns sit one per line (single-column `def p { x: int }`, `#` comments, and unquoted defaults running to the end of the line are valid), and any unrecognised token — including a second column on the same line, a misspelt flag, or `default` with no value — fails with `:syntax`.
