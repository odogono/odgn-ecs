# EDL validation and portable values

[Issue #113](https://github.com/odogono/odgn-ecs/issues/113) closes the open differences in how the languages check values, so the same EDL source or Host write gives the same World, or the same refusal, in both. It ships as four PRs, in the order below. Each one carries the spec rule, shared cases and both implementations under [ADR 0001](../adr/0001-shared-behaviour-changes-every-implementation-in-one-pr.md), and moves its entries in [the discrepancies](../../spec/discrepancies.md) to Resolved. Keep the issue open until all four ship.

Each PR:

- covers refused writes and rollback for Build, Migration and direct Store writes;
- exercises memory and SQLite in both languages, and Mnesia in Elixir;
- adds its values to the `tools/interchange` stages, so each language reads back what the other wrote, and runs `bun run check:interchange`;
- adds a changelog fragment marked `breaking: true` where it changes what a TypeScript caller gets. The four go out together in the next coordinated minor release.

Reload Preflight already follows the rules for values that 2 and 3 below give everything else (`reload/validate.ts`, `reload/validate.ex`). Its checks are private, so the fixes move them into the Store and Preflight then uses them there.

## 1. World time is a safe integer (S8)

Refuse a World time that isn't a non-negative safe integer before anything is written, with the language's argument error. This covers `NaN`, negatives and fractions. It applies to the Store's write and the engine's start time, `step` with `at`, and `advance`, in both languages. Today TypeScript's `advance(1.5)` stores `"1.5"` and `advance(NaN)` stores `"NaN"`, and Elixir then raises when it starts its engine on that file.

The TypeScript Frame time in `ecs_meta` is a separate clock and stays fractional ([store.md](../../spec/store.md#engine-state)).

A file that already holds a fractional World time gets no tolerance. Elixir keeps refusing it, and `storage.md` says so. The interchange stages add a World time beyond 2^32 ms.

## 2. Unknown and omitted properties (E3, E5, S7)

EDL and the TypeScript World API follow [the Store's rules](../../spec/store.md#writing-and-reading-components):

- **An unknown property** is `unknown_property` everywhere: EDL, `world.create` and assignment through a proxy. TypeScript's World layer drops it today.
- **An omitted property** takes its declared default, or null.
- **An explicit null** bypasses the default.
- **A required property** that is omitted, or set to null, is `missing_value`. EDL reports both as `store`.

This removes all of TypeScript's filling with `""`, `0`, `false`, `[]` or the current time. The cause: the World layer treats a column with no flag as required (`component/defaults.ts`), while the Store treats it as optional, and EDL-defined columns carry no flag.

Fix Elixir's Migration in the same PR. When a Migration writes a value the Store refuses to an Entity's existing Component, it raises `MatchError` (`migrate.ex`). It must return the same `store` error a Build gives and roll back. Add Migration cases for each refusal.

A World TypeScript built before this fix holds `""` or `0`, in both the stored component and `edl_value`, where its EDL left a property out. After the fix, the EDL gives null there. The next Migration compares the recorded value, the live value and the EDL's value, as Reload already does. It rewrites the property to null where play left it alone, and keeps play's value where play changed it. Say this in the fragment.

Shared cases compare the stored Component and the saved `edl_value` after Build and after Migration, for each of:

- a property left out with no flag;
- a property left out marked `not null`;
- a property left out that has a declared default;
- an explicit null with a default;
- an explicit null on a `not null` property.

The interchange stages add a property left out, which must read back as null.

## 3. Integers within the safe range (E7, S6, E4)

Follow [ADR 0014](../adr/0014-keep-shared-integers-within-the-safe-range.md):

- The Store refuses, as `invalid_value`, a whole number outside ±9,007,199,254,740,991 in `int` and `eid` properties, and nested in `json` and `array` properties. EDL reports `store`.
- `float` properties are exempt.
- Both languages accept a whole-number float in an `int` or `eid` property and store an integer. Today Elixir refuses `2.0`.
- Preflight uses the Store's check, and so stops refusing large whole numbers in `float` properties.
- Check every value before writing, so Elixir no longer raises `ArgumentError` from SQLite beyond 64 bits, and TypeScript no longer stores a `REAL`.
- On read, TypeScript refuses an integer outside the range with `invalid_value` instead of rounding it. Both languages refuse a `REAL` in an `int` or `eid` column. `storage.md` documents both, with no format change.

Cases try both signs at 9,007,199,254,740,991, 9,007,199,254,740,992, 2^63 − 1 and 12,345,678,901,234,567,890, and try `2.0`. Each value goes through EDL and through the Store, in `int`, `json` and `float` properties. The interchange stages add ±9,007,199,254,740,991 in an `int` property and nested in `json`.

## 4. Syntax error positions (E8)

Both languages place a syntax error as TypeScript does today:

- at the source file, and the 1-based line and column of the first character the parser can't accept;
- at the end of the input when the input ends too early;
- with columns counted in Unicode code points, as semantic diagnostics already are.

Elixir reports column 1 of the definition that failed, and gets the line wrong when the error is on a later line of a multi-line definition.

Message text may still differ. Semantic diagnostics stay as they are.

The parse step in `corpus/README.md` gains optional `file`, `line` and `column` checks. Cases cover:

- blank lines before the error;
- an error inside an included file;
- non-ASCII text, including an emoji, before the error on the same line;
- an error on a later line of a multi-line definition;
- input that ends too early.
