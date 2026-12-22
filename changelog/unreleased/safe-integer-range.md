---
type: fix
scope: store
breaking: true
---

Keep shared integers within the safe range `±9,007,199,254,740,991` (`±(2^53 − 1)`) in both TypeScript and Elixir ([ADR 0014](docs/adr/0014-keep-shared-integers-within-the-safe-range.md)). Both Stores refuse whole numbers outside that range as `invalid_value` (reported as `store` in EDL and rolled back) in `int`, `eid`, `json`, and `array` properties, accept whole-number floats such as `2.0` in `int` and `eid` properties and store integers, and leave `float` properties exempt. Reload Preflight now uses the Store's check directly and accepts large whole numbers in `float` properties.

Migration note:

- **Elixir callers:**
  - Writes with whole numbers outside `±9,007,199,254,740,991` in `int`, `eid`, `json`, or `array` properties (including EDL Builds and Migrations) now return `{:error, %OdgnEcs.Error{kind: :invalid_value}}` (or `{:error, %OdgnEdl.Error{kind: :ecs}}` in EDL) instead of storing 64-bit integers or raising `ArgumentError` from SQLite.
  - Whole-number floats such as `2.0` are now accepted in `int` and `eid` properties and stored as integers.
  - Reading an existing SQLite file that holds an exact 64-bit SQLite `INTEGER` beyond `±(2^53 − 1)` continues to succeed (including in `OdgnEcs.snapshot/2`), but restoring or forking such a snapshot via `OdgnEcs.restore/3` or `OdgnEcs.fork/3` returns `{:error, %OdgnEcs.Error{kind: :invalid_value}}` until those values are brought within `±(2^53 − 1)`.
  - Reading a SQLite `REAL` stored in an `int` or `eid` column now refuses with `invalid_value`: `OdgnEcs.get/3`, `select/3`, and `components/2` raise `%OdgnEcs.Error{kind: :invalid_value}`, `OdgnEcs.snapshot/2` returns `{:error, %OdgnEcs.Error{kind: :invalid_value}}`, and `OdgnEdl.migrate/3` returns `{:error, %OdgnEdl.Error{kind: :ecs}}` and rolls back.
- **TypeScript callers:**
  - Writes with whole numbers outside `±9,007,199,254,740,991` in `int`, `eid`, `json`, or `array` properties (including numbers returned by `toJSON`), non-finite numbers in `float`, `json`, or `array`, or circular references in `json` or `array` now throw `StoreError('invalid_value')` (or `store` in EDL) instead of rounding or storing a `REAL` in SQLite. The Store also stores a plain copy of `json` and `array` objects/arrays rather than keeping the caller's object reference.
  - Opening an existing SQLite World file that holds out-of-range integers or a `REAL` in an `int` or `eid` column still succeeds, but reading an affected component now throws `StoreError('invalid_value')` instead of returning a rounded number.
  - `sqlite-wasm` now binds large whole doubles (such as `1e20` in `float` columns) as IEEE doubles instead of overflowing `sqlite3_bind_int64`.
- **Reload Preflight (both languages):** Preflight now delegates value checks to the Store and no longer refuses large whole numbers in `float` properties.
