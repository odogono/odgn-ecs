# EDL validation and portable values

[Issue #113](https://github.com/odogono/odgn-ecs/issues/113) closes the open differences in how the languages check values, so the same EDL source or Host write gives the same World, or the same refusal, in both. It ships as four PRs, in the order below. Each one carries the spec rule, shared cases and both implementations under [ADR 0001](../adr/0001-shared-behaviour-changes-every-implementation-in-one-pr.md), and moves its entries in [the discrepancies](../../spec/discrepancies.md) to Resolved. Keep the issue open until all four ship.

| Stage | Implementation | Current rules |
| --- | --- | --- |
| 1. World time and timers | Merged [#127](https://github.com/odogono/odgn-ecs/pull/127) | [Engine](../../spec/engine.md) |
| 2. Unknown and omitted properties | Merged [#128](https://github.com/odogono/odgn-ecs/pull/128) | [Component writes](../../spec/store.md#writing-and-reading-components) and [EDL](../../spec/edl.md) |
| 3. Integer range | Merged [#130](https://github.com/odogono/odgn-ecs/pull/130) | [Types](../../spec/store.md#types), [Storage](../../spec/storage.md#units-and-ranges), and [EDL](../../spec/edl.md) |
| 4. Syntax error positions | In review [#131](https://github.com/odogono/odgn-ecs/pull/131) | [EDL diagnostics](../../spec/edl.md#validation-and-diagnostics) |

Each PR:

- covers refused writes and rollback for Build, Migration and direct Store writes;
- exercises memory and SQLite in both languages, and Mnesia in Elixir;
- adds its values to the `tools/interchange` stages, so each language reads back what the other wrote, and runs `bun run check:interchange`;
- updates the spec files and guides listed under its section, following "Docs that change with the code" in [`CODING_STANDARDS.md`](../../CODING_STANDARDS.md);
- adds a changelog fragment marked `breaking: true` where it changes what a caller in either language gets, with a migration note. The four go out together in the next coordinated minor release.

In 0.5.0, Reload Preflight followed stage 2 and stage 3 apart from `float` properties (`reload/validate.ts`, `reload/validate.ex`). Its checks are private, so the fixes move them into the Store and Preflight then uses them there.

## 1. World time is a safe integer (S8)

Refuse a World time that isn't an integer from 0 to 8,060,514,454,740 ms before anything is written, with the language's argument error. This covers `NaN`, negatives and fractions. The upper bound is the last World time whose timer instant, in microseconds since the Unix epoch, stays within ±(2^53 − 1) ([ADR 0014](../adr/0014-keep-shared-integers-within-the-safe-range.md), [storage](../../spec/storage.md#units-and-ranges)). It falls in 2255. Both languages require an integer timer instant from −9,007,199,254,740,991 to 9,007,199,254,740,000 µs inclusive ([engine rules](../../spec/engine.md)).

The rule applies to the Store's write and the engine's start time, `step` with `at`, and `advance`, in both languages. In 0.5.0, TypeScript's `advance(1.5)` stored `"1.5"` and `advance(NaN)` stored `"NaN"`. Elixir then raised when it started its engine on that file.

The TypeScript Frame time in `ecs_meta` is a separate clock and stays fractional ([store.md](../../spec/store.md#inspecting-clocks-and-system-schedules)).

Both languages can open a file containing a fractional, negative, non-numeric or out-of-range World time. Reading World time, starting the engine or inspecting clocks then raises the language’s argument error ([storage rules](../../spec/storage.md#units-and-ranges)). The interchange stages add a World time beyond 2^32 ms.

- **Spec:**
  - `spec/store.md`, under Engine state;
  - `spec/engine.md`;
  - `spec/storage.md`, Units and ranges.
- **Guides:** `impl/ts/ecs/docs/engine.md` and `impl/elixir/odgn_ecs/ENGINE.md`, for the start time, `step` with `at`, and `advance`.

## 2. Unknown and omitted properties (E3, E5, S7, E12)

EDL and the TypeScript World API follow [the Store's rules](../../spec/store.md#writing-and-reading-components):

- **An unknown property** is `unknown_property` everywhere: EDL, `world.create` and assignment through a proxy. In 0.5.0, TypeScript's World layer dropped it.
- **An omitted property** takes its declared default, or null.
- **An explicit null** bypasses the default.
- **A required property** that is omitted, or set to null, is `missing_value`. EDL reports both as `store`.

This removes all of TypeScript's filling with `""`, `0`, `false`, `[]` or the current time. The cause: the World layer treats a column with no flag as required (`component/defaults.ts`), while the Store treats it as optional, and EDL-defined columns carry no flag.

Fix Elixir's Migration in the same PR (E12). When a Migration writes a value the Store refuses to an Entity's existing Component, it raises `MatchError` (`migrate.ex`). It must return the same `store` error a Build gives and roll back. Add Migration cases for each refusal.

A World TypeScript built before this fix holds `""` or `0`, in both the stored component and `edl_value`, where its EDL left a property out. After the fix, what happens on the next Migration depends on the property:

- **An optional property:** the EDL now gives null. The Migration compares the recorded value, the live value and the EDL's value, as Reload already does. It rewrites the property to null where play left it alone, and keeps play's value where play changed it.
- **A `not null` property with no default:** the EDL omission is now `missing_value`, so the Migration fails and rolls back. The author must give the value in the EDL, or declare a default.

Say both in the fragment, and add a shared case for each.

Shared cases compare the stored Component and the saved `edl_value` after Build and after Migration, for each of:

- a property left out with no flag;
- a property left out marked `not null`;
- a property left out that has a declared default;
- an explicit null with a default;
- an explicit null on a `not null` property.

The interchange stages add a property left out, which must read back as null.

- **Spec:** `spec/edl.md`, where Build and Migration apply the Store's rules; it already says this for Preflight.
- **Guides:**
  - `impl/ts/ecs/docs/EDL.md` and `impl/elixir/odgn_ecs/EDL.md`;
  - `impl/ts/ecs/docs/api.md`, for the refusals from `world.create` and proxies;
  - `impl/ts/ecs/src/edl/COMPONENT-DEFS.md`, if it still describes the filling.

## 3. Integers within the safe range (E7, S6, E4)

Follow [ADR 0014](../adr/0014-keep-shared-integers-within-the-safe-range.md):

- The Store refuses, as `invalid_value`, a whole number outside ±9,007,199,254,740,991 in `int` and `eid` properties, and nested in `json` and `array` properties. EDL reports `store`.
- `float` properties are exempt.
- Both languages accept a whole-number float in an `int` or `eid` property and store an integer. In 0.5.0, Elixir refused `2.0`.
- Preflight uses the Store's check, and so stops refusing large whole numbers in `float` properties.
- Check every value before writing, so Elixir no longer raises `ArgumentError` from SQLite beyond 64 bits, and TypeScript no longer stores a `REAL`.
- On read, TypeScript refuses an integer outside the range with `invalid_value` instead of rounding it. Both languages refuse a `REAL` in an `int` or `eid` column. `storage.md` documents both, with no format change.

This breaks Elixir callers too. In 0.5.0, Elixir accepted writes beyond ±(2^53 − 1) and returned a `REAL` from an `int` column as a float. This stage refuses both.

Cases try both signs at each of these values, and try `2.0`:

- 9,007,199,254,740,991 and 9,007,199,254,740,992;
- 2^63 − 1;
- 12,345,678,901,234,567,890, beyond signed 64 bits;
- `1e20`, beyond 2^64, through the Store, since EDL has no exponent literal.

Each value goes through EDL and through the Store, in `int`, `eid`, `json`, `array` and `float` properties. The interchange stages add ±9,007,199,254,740,991 in an `int` property and nested in `json`.

- **Spec:**
  - `spec/store.md`, Writing and reading components;
  - `spec/edl.md`, where Preflight's value rules defer to the Store;
  - `spec/storage.md`, Units and ranges, where this rule replaces the **(gap)** note.
- **Guides:** both `EDL.md` guides.

## 4. Syntax error positions (E8)

Both languages place a syntax error as TypeScript did in 0.5.0:

- at the source file, and the 1-based line and column of the first character the parser can't accept;
- at the end of the input when the input ends too early;
- with columns counted in Unicode code points, as semantic diagnostics already are.

In 0.5.0, Elixir reported the start of the definition that failed, so it got the line wrong when the error was on a later line of a multi-line definition.

Message text may still differ. Semantic diagnostics stay as they are.

The parse step in `corpus/README.md` gains optional `file`, `line` and `column` checks. Cases cover:

- blank lines before the error;
- an error inside an included file;
- non-ASCII text, including an emoji, before the error on the same line;
- an error on a later line of a multi-line definition;
- input that ends too early.

- **Spec:** `spec/edl.md`, its diagnostics section.
- **Guides:** both `EDL.md` guides.
