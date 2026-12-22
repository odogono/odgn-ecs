# Entity Definition Language (EDL)

EDL is a compact, declarative syntax for defining atoms (reusable templates), entities (instances), and inline component schemas.

## Overview

- Define reusable data with `atom` blocks; define entities with `entity` blocks.
- Atoms and entities contain component blocks: `componentName { key: value ... }`.
- A value can be an object or array, as in JSON, but commas between entries are optional: `props: { to: $hall oneWay: true tags: ["a" "b"] }`.
- Atoms and entities can extend one or more bases using `:`. Rightmost base wins on conflicts.
- Inline component schemas can be declared with `def <name> { ... }`.
- EDL has no commands (Hero World ADR 0007): a line starting with `!` is a parse error. Write the value inline on the entity or atom.

## Atoms

- Basic: `atom Name { ComponentA { ... } ComponentB { ... } }`
- Inheritance: `atom Name: BaseA BaseB { ... }`
  - Multiple bases allowed; merge is shallow per component, rightmost overrides.
  - Circular inheritance is detected and reported.

Example:

```
atom base { thing { size: 10 weight: 20 } }
atom child: base { thing { size: 15 } }
```

## Entities

- Basic: `entity Name { ComponentX { ... } }`
- Inheritance: `entity Name: Base1 Base2 { ... }`
  - Only Atoms may be bases. Forward references are supported.
  - Merge/override rules identical to atoms.

Example:

```
entity chest: child {}
# chest.thing -> { size: 15, weight: 20 }
```

## Preflight

Inspect an EDL edit against a running World between executions. First finish any open Change Scopes and resolve pending writes. The Host chooses when to do this.

```ts
import { composeEDL, createWorld } from '@odgn/ecs';
import {
  applyReload,
  createReloadSession,
  preflightReload
} from '@odgn/ecs/reload';

const composition = composeEDL('def p { x: int }\nentity gate { p { x: 10 } }');
const world = await createWorld(composition);
const session = createReloadSession(world, { composition });
const preview = preflightReload(session, {
  edl: 'entity gate { p { x: 15 } }'
});
if (preview.status === 'ready') {
  console.log(preview.plan.entities[0]?.components?.p?.x); // 15
} else {
  console.log(preview.status, preview.diagnostics);
}
```

The gate still has x = 10. [Preflight](../../../../spec/edl.md#preflight) stops at a preview. It never spends Entity IDs or flushes writes. With the Talk adapter and verified `scriptSources`, pass `scripts: { "gate.talk": newSource }` alongside `edl` or on its own. Review `plan.scriptReview?.changes` before approval. A replacement affecting an Active Run or raising a compatibility warning returns `restart_required`.

Check the first preview when migrating an older World built before omitted-property alignment. If that World recorded a filled zero or empty fallback for an omitted optional column, Preflight keeps the recorded value as the baseline and proposes `null` when the column has no declared default.

## Applying an approved plan

Once the Host approves the preview, apply it between executions with exclusive access to the Writer.

```ts
if (preview.status === 'ready') {
  const result = applyReload(session, preview.plan);
  if (result.status === 'applied') {
    console.log(result.report.ids.gate, result.report.hash);
    // The session now uses the approved Composition.
  } else {
    console.log(result.status);
    // Handle this outcome before continuing play.
  }
}
```

Application uses the inspected files even if they have since changed. On success the gate has x = 15. Later edits compare against that authored value. See [application outcomes](api.md#applying-a-reload-plan) for retry and recovery.

## Composition and Overrides

Use `override` to change one named Entity in generated input. Compose each entry point separately to inspect the original and the edited result without creating a World.

```ts
import { composeEDL, createWorld, migrateEDL } from '@odgn/ecs';

const generated = `def position { x: int }
entity gate { position { x: 10 } }`;
const baseline = composeEDL(generated);
const edited = composeEDL(
  'include "base.edl"\noverride gate { position { x: 15 } }',
  { path: '/main.edl', readFile: () => generated }
);
const gate = edited.entities[0]!;
console.log(gate.components.position?.x); // 15
console.log(gate.componentProvenance.position?.winner.kind); // override
console.log(gate.provenance.position?.x?.history.map(a => a.value)); // [10, 15]

const world = await createWorld(baseline);
migrateEDL(world, edited);
```

The same frozen result works with `world.executeEDL`. Applying it uses the inspected source hash and never rereads includes. Bare References stay symbolic until application. Use `isReference(value)` and `value.path` to follow an assignment through another Entity's Provenance.

Use `componentProvenance` to trace the blocks that supplied a Component. Even an empty block such as `tag {}` records its location. It leaves inherited properties and their `provenance` intact.

An Override can add Components or assign properties. Disjoint changes compose in any order. Two Overrides writing the same property conflict even for equal values. Replace lists and JSON values whole. A Script supplied by an Override belongs to the Entity and resolves relative to the supplying file.

On failure, inspect `EDLError.diagnostics` for the ordered kinds, source identifiers, positions, affected names and property paths, and related locations. See the [shared rules](../../../../spec/edl.md#composition) for source validation and Migration behaviour.

## Components and Properties

- Component block: `ComponentName { key: value key2: value2 }`
- Keys are converted to camelCase.
- Values:
  - Strings: `"text"`
  - Numbers: `123`, `3.14`
  - Booleans: `true`, `false`
  - Null: `null`
  - Arrays: `[1, 2, 3]`
  - References: `$name`, `$name.comp.prop`, `$name.comp.items.1`
    - References resolve against inherited/own data, then recursively if the value is itself a reference.

## Inline Component Schemas (def)

Define component schemas inline; these can be used by entities like any other component.

```
def user {
  name: string null
  email: email not null is_unique
  age: int default 0
  height: float default 0.0
  is_active: boolean default true
  created_at: datetime default current_timestamp
}
```

- Columns: `<name>: <type> [flags...]`
  - Write one column per line (a single column may sit on the same line as `{` and `}`, as in `def p { x: int }`).
  - Flags
    - `null` (default), `not null` (required)
    - `is_unique`
    - `default <raw tail of line>` (quotes and spaces preserved; runs to an unquoted `#`, line break, or `}`; for `json` columns, an object or array literal is also accepted)
  - Inline `#` comments are allowed at the end of a column line.
  - Any token the column grammar does not recognise — including a second column on the same line (such as `def p { x: int y: int }`), a misspelt flag, or `default` with no value — fails parsing with `syntax` at the first unrecognised token.
- Each `def` name may be declared only once across composed files. Repeating a `def` name, even with identical columns, fails Composition with `duplicate_definition`, pointing to the later block with the earlier block as a related location.

## Scripts

Attach a NorthTalk Script to an atom or entity with a plain `script` component. Declare it like any other component:

```
def script {
  src: string not null
}

atom door: exit {
  door   { is_locked: true }
  script { src: "door.talk" }
}

entity front_door: door {}
entity vault_door: door {
  script { src: "vault.talk" }
}
```

- `src` is stored as written. When `executeEDL` is given the file's `path` (`world.executeEDL(edl, { path })`), the owner's source path is resolved relative to the `.edl` file.
- Inheritance works as for any component, so `front_door` has a `script` component copied from `door`.
- Sharing rule: only an atom or entity that declares `script` itself **owns** a Script. An entity that inherits `script` from its atom shares that atom's Script and does not get its own copy. Above, `door` and `vault_door` own Scripts; `front_door` shares `door`'s.
- `world.getScriptOwners()` lists owners as `{ kind: 'atom', name, src }` or `{ kind: 'entity', eid, src }`.
- `serializeEDL` writes `script` like any other component.

## Migrating a world

`executeEDL` builds a world: it is the Migration of an empty world (Hero World ADR 0007), so it throws on a world already built and records what a Migration later compares against. It saves each entity's Definition name (`entity hall` → `hall`) with its id, and a hash of the EDL source. A world built once can later be brought up to date with a changed EDL (Hero World ADR 0005):

```ts
import { isEDLChanged, migrateEDL } from '@odgn/ecs/edl';

if (isEDLChanged(world, edl)) {
  const plan = migrateEDL(world, edl, { dryRun: true, path });
}
```

- New Definition names are created. An entity with no name is made only by the Build, since a Migration can't match it to the entity it made. An entity deleted during play is listed in `missing` and not brought back.
- For an entity already in the world, components the EDL now gives it are added if missing. The world saves the value the EDL last set for each component, and a component is set to what the EDL now says only if the world still holds that value (Hero World ADR 0008). Otherwise, such as after a Script or an admin changed it live, it is left alone and listed in `kept`, so a dry run shows an EDL edit that won't land. Static components are removed when the EDL no longer gives them; a component defined with `playState: true` (`defineComponent({ id, playState: true, schema })`) is never removed. A world built before values were saved sets its static components and keeps its Play state, listing it in `kept`.
- To rename an entity, say what it used to be called: `entity garden_door was shed_door { … }`. The migration gives the existing entity the new Definition name, keeping its id and state, and lists it in `renamed`; without `was`, a renamed entity is created anew and the old one is reported `gone`. Once every world has migrated, the `was` can be removed. The old name must not still be defined.
- Lineage and Script owners are rewritten from the EDL.
- Entities whose name is gone from the EDL are listed in `gone`. Pass `prune: eid => …` to take them out of play; their names are then forgotten.
- `dryRun: true` returns the plan and changes nothing.

## Error Handling

- Parse errors report the source file (`<input>` for unnamed text), the 1-based line and the 1-based Unicode code point column of the first character the parser cannot accept (or the end of the input when the input ends too early), along with a line/column frame. Unrecognised tokens inside `def` blocks (such as a second column on the same line or misspelt flags) are reported here.
- Repeating a `def` name across composed files fails Composition with `duplicate_definition` (even when identical), with the earlier block in `related`.
- Circular inheritance and circular value references are reported.
- Unknown entity references in `$` paths or `entity ... :` lists are reported.
- An unknown Atom base is an error, even in an unused Atom.
- Build and Migration follow the Store's value rules: unknown properties, invalid types, whole numbers outside `±9,007,199,254,740,991` in `int`, `eid`, `json`, or `array` properties, and required (`not null`) properties that are omitted with no default, or set to `null`, fail with `store` (`EDL_STORE`) and roll back. Whole-number floats such as `2.0` are accepted in `int` and `eid` properties and stored as integers; `float` properties accept any finite number. Omitted optional properties take their declared default or `null`, and explicit `null` bypasses defaults.

## Tips

- Prefer atoms for reusable templates; compose with multiple bases when helpful.
- Use rightmost precedence to override specific properties in derived definitions.
- Keep component shapes consistent with their `def` schema where applicable.
