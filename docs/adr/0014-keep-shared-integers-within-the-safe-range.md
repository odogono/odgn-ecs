# Keep shared integers within the safe range

SQLite and Elixir hold 64-bit integers exactly, but a JavaScript number holds integers exactly only within ±9,007,199,254,740,991 (±(2^53 − 1)). Before [#113](https://github.com/odogono/odgn-ecs/issues/113), Elixir stored any 64-bit integer, while TypeScript rounded larger ones, stored those beyond 64 bits as `REAL` in an `int` column, and read Elixir's large integers back changed, with no error. For a World file that either language can write and read without changing a value, we chose to limit shared integers to that safe range in both languages.

## The rule

- The Store refuses, as `invalid_value`, a whole number outside the range in an `int` or `eid` property, or nested anywhere in a `json` or `array` property. EDL reports the refusal as `store`.
- A whole-number float such as `2.0` is accepted in an `int` or `eid` property and stored as an integer. A TypeScript Store can't tell `2.0` from `2`, so for direct writes this is the only rule both languages can follow, and EDL follows the same rule. It settles E4 in [the discrepancies](../../spec/discrepancies.md).
- A `float` property accepts any finite float, so `1e20` stays valid there.
- Reload Preflight uses the Store's check rather than one of its own, so a Preflight and a Build can't disagree about a value.

## Files that already hold larger values

The storage format doesn't change, and nothing upgrades these values.

- Elixir keeps reading an exact integer beyond the range, which it may already have written.
- TypeScript refuses to read that component, with `invalid_value`, instead of returning a rounded number. Opening the World still succeeds.
- Both languages refuse to read a `REAL` that an earlier TypeScript stored in an `int` or `eid` column.

## Considered options

- **Exact 64-bit integers everywhere.** TypeScript would have to read every integer as a `BigInt`, or mix `BigInt` with `number` by size. Every caller, the proxies, JSON values and NorthTalk would have to handle both. That is a large cost for values no current World needs.
- **Allow 64 bits in Elixir and document TypeScript's loss.** This keeps a file one language writes that the other silently changes, which is the failure #113 set out to remove.
- **EDL keeps a literal's float-ness**, so `2.0` is refused in an `int` property while `2` is accepted. A Host writing the same value from JavaScript couldn't carry the distinction, so EDL and direct writes would disagree in TypeScript.
- **Check only at the EDL boundary.** A Host's direct writes would still produce such files.
