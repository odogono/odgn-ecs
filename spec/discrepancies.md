# Discrepancies

Where the TypeScript and Elixir implementations still behave differently. Each entry gives a minimal reproduction and the intended rule, where one is decided. Fixing an entry follows [ADR 0001](../docs/adr/0001-shared-behaviour-changes-every-implementation-in-one-pr.md): the rule, a corpus case and every implementation change in one PR, and the entry moves to [Resolved](#resolved).

The register records differences between the languages. Within one language, every backend gives the same results and errors for shared behaviour ([`store.md`](store.md), [ADR 0004](../docs/adr/0004-separate-worlds-from-storage-backends.md)), so a difference between memory and SQLite, or Mnesia in Elixir, is a bug, not an entry. What only one backend offers, such as raw SQL or Mnesia's own error kinds ([language-specific extensions](README.md#language-specific-extensions)), is not shared behaviour, and neither are connection settings such as those in S9.

Neither the extraction baseline nor the interchange corpus depends on an open entry. None of them loses data in a World file that both languages write and read. They show up when EDL or data goes beyond what the other language accepts.

Found by running both implementations side by side for [#5](https://github.com/odogono/odgn-ecs/issues/5).

## Open

### EDL

**E4. A float written to an `int` property.**

- **Reproduction:** `entity a { stats { hp: 2.0 } }`.
- **Elixir:** fails with `store`.
- **TypeScript:** stores `2`. Its parser reads `2.0` as the number 2.
- **Intended:** accept a whole-number float in an `int` or `eid` property and store an integer, in the Store of both languages, as Reload Preflight already does ([ADR 0014](../docs/adr/0014-keep-shared-integers-within-the-safe-range.md)).

**E7. Integers beyond 64 bits in EDL.**

- **Reproduction:** `entity a { shape { x: 12345678901234567890 } }`.
- **TypeScript:** rounds the number silently and stores it as a `REAL` in the `int` column, as `1.2345678901234567e+19`. A `json` property keeps the rounded `12345678901234567000`.
- **Elixir:** raises an `ArgumentError` from SQLite instead of returning an EDL error, in Build, Migration and a direct `put`. The savepoint is rolled back first.
- **Intended:** fail with `store`, from the Store's range check ([ADR 0014](../docs/adr/0014-keep-shared-integers-within-the-safe-range.md)).

**E8. Syntax error positions.**

- **Position:** an Elixir syntax error is placed at the start of the definition that failed, so on its first line even when the error is on a later one. TypeScript gives the line and column of the first character it can't accept, counting Unicode code points, or the end of the input.
- **Intended:** TypeScript's placement, checked by the parse step ([plan](../docs/plans/edl-validation.md#4-syntax-error-positions-e8)).

**E10. The Migration plan's shape.**

- **Order:**
  - Elixir sorts each entity's component lists by name. TypeScript keeps EDL order.
  - Elixir sorts `gone` by id. TypeScript lists deleted names first.
- **`lineage`:** Elixir includes `lineage: nil` for an entity whose bases didn't change. TypeScript leaves the key out.
- **Effect:** the plans hold the same entries, so cases compare them sorted.

**E11. When a World counts as built.**

- **Elixir:** when it has an EDL hash.
- **TypeScript:** when it has a hash or any Definition name.
- **Effect:** with Builds now all or nothing, the two differ only for a World given names some other way.

### Storage and values

**S1. `ecs_meta`.**

- **TypeScript:** its World creates this table on SQLite backends, for the Frame loop's time.
- **Elixir:** reads the table during transfer but never creates or writes it.
- **Effect:** allowed. Both SQLite implementations accept an empty table or just `time = '0'` in a destination. A non-zero Frame time or an unknown key prevents Restore and Fork. When capturing a source, Elixir requires an explicit mapping or opt-out for a populated table. Interchange checks ignore the table while empty.

**S2. SQL text.**

- **The trigger:** the `edl_definition_deleted` trigger quotes `"c_edl_definition"` in Elixir and not in TypeScript.
- **The timers table:** the whitespace in `ecs_engine_timers` differs.
- **Order:** objects are created in a different order.
- **Effect:** allowed. The objects are the same.

**S3. How a whole-number float is written as JSON.**

- **Elixir:** writes `2.0`.
- **TypeScript:** writes `2`.
- **Where it shows:** in `json` and `array` properties, in `edl_value`, and in a definition's `default`.
- **Effect:** readers take the two as the same number. A definition whose default is such a float is rewritten, unchanged in meaning, whenever the other language defines it.
- **Recordings:** a float property with value 2 costs 7 bytes as `{"v":2}` in TypeScript and 9 as `{"v":2.0}` in Elixir. At an 8-byte limit Elixir omits the value while TypeScript retains it. The [Recording rule](store.md#recording-committed-component-changes) measures each runtime's compact JSON, so identical byte limits can also evict different records.
- **Intended:** compare as numbers, as `edl_value` now does. Writing one form is a format question for [ADR 0002](../docs/adr/0002-the-storage-format-is-versioned-apart-from-the-packages.md).

**S4. Key order in `edl_value`.**

- **TypeScript:** sorts keys with `localeCompare`, so `a` comes before `B`.
- **Elixir:** sorts bytewise.
- **Effect:** the texts differ only for mixed-case or underscore keys. Values are compared as JSON, so neither counts as a change.

**S5. Time defaults.** `current_timestamp` and `current_time` resolve to milliseconds in TypeScript and microseconds in Elixir. `current_date` is the same in both.

**S6. Integer range in TypeScript.**

- **Reads:** TypeScript reads integers as JavaScript numbers, which lose precision beyond ±2<sup>53</sup> − 1, with no error. That includes integers in `json` values. Writing such a value back stores a `REAL` in an `int` column.
- **Writes:** its `int` check accepts any whole-number double. One beyond 2<sup>63</sup>, such as `1e20`, is stored as a `REAL` in an `int` column.
- **Elixir:** accepts only integers in an `int` column, and stores and reads any 64-bit integer exactly, beyond ±2<sup>53</sup> − 1. It reads a `REAL` in an `int` column as a float.
- **Intended:** shared data stays within ±2<sup>53</sup> − 1. Both Stores refuse a write outside it, and TypeScript refuses a read outside it ([ADR 0014](../docs/adr/0014-keep-shared-integers-within-the-safe-range.md)).

**S9. Connection settings.**

- **Elixir:** opens with `journal_mode = WAL`, `synchronous = FULL` and an exclusive lock.
- **TypeScript:** opens Bun files in WAL mode, unless read-only, and opens sqlite-wasm files with a rollback journal.
- **Effect:** allowed. These belong to the connection and the file, and every implementation opens the others' files.

### Upgrades only one implementation makes

Both are tolerances of format 1 ([storage](storage.md#format-1s-tolerances)): they leave a file in format 1.

**U1. `talk_timer` entities.**

- **Elixir:** its SQLite backend (`OdgnEcs.SQLite.engine_ensure/1`) moves these into `ecs_engine_timers`.
- **TypeScript:** doesn't, as no World its engine ran ever had them.
- **To open such a World in TypeScript:** open it in Elixir first.

**U2. The `edl_definition_name` table.**

- **Elixir:** its SQLite backend (`OdgnEcs.SQLite.edl_ensure/1`) moves this table into the `edl_definition` component and `edl_deleted_name`.
- **TypeScript:** neither reads nor moves it.
- **To open such a World in TypeScript:** open it in Elixir first.

## Resolved

[EDL validation (#113)](https://github.com/odogono/odgn-ecs/issues/113):

- **E3, E5, E12 and S7. Unknown and omitted properties.** Both languages' EDL Builds and Migrations and TypeScript's World API (`world.create`, `addComponent` and proxies) now follow the Store's value rules (`corpus/edl/properties.json`): unknown properties fail with `unknown_property`, omitted properties take their declared default or `null`, explicit `null` bypasses defaults, and omitted or `null` required (`not null`) properties fail with `missing_value`. TypeScript's World layer no longer fills omissions with `""`, `0`, `false`, `[]` or the current time, and Elixir Migrations return `{:error, %OdgnEdl.Error{kind: :ecs}}` and roll back instead of raising `MatchError` on Store refusals.
- **S8. Fractional World time.** Both languages now refuse any World time that isn't an integer from `0` to `8,060,514,454,740` ms (and any timer instant outside `−9,007,199,254,740,991..9,007,199,254,740,000` µs) before writing, with `TypeError` in TypeScript and `ArgumentError` in Elixir, across Store writes, engine start time, `step` with `at`, and `advance` (`corpus/steps/world-time.json`). Both languages also refuse an existing SQLite file holding a fractional or out-of-range `ecs_engine_meta.world_time` when reading World time or starting the engine. TypeScript's Frame time in `ecs_meta` stays fractional.

[EDL Composition (#78)](https://github.com/odogono/odgn-ecs/issues/78) aligns the following behaviour in [shared cases](../corpus/edl/composition.json).

- **E1 and E2.** Both languages reject duplicate Atom and Entity names and unknown Atom bases. TypeScript previously accepted both.
- **E6.** A path through null or a numeric step into a map now fails with `missing_property` in both languages.
- **E8, semantic errors.** Both report independent errors together with original token locations. The parser difference for malformed syntax remains open.
- **E9.** TypeScript now preserves blank lines inside strings and `#` inside single quotes when composing text.

**T1. A Request whose Segment destroys its own Receiver.** Fixed in [#63](https://github.com/odogono/odgn-ecs/pull/63). With reactor 0.41.0, the deleting Segment replies before held work is cancelled. The shared lifetime case checks the reply and the follow-up Step. See [NorthTalk #2572](https://github.com/odogono/odgn-talk/issues/2572).

Fixed in [#5](https://github.com/odogono/odgn-ecs/issues/5), each with corpus cases or tests in both languages:

- **A required Reference:**
  - **Before:** TypeScript's builder made every Reference optional, so Elixir refused to open its Worlds when it declared the Reference required.
  - **Now:** `s.entityId().required()` declares it required.
  - **Pre-extraction Worlds:** a World the pre-extraction TypeScript wrote stores every Reference optional, and must be opened that way.
- **A quoted `"$name"`:**
  - **Before:** TypeScript resolved it as a Reference.
  - **Now:** only a bare `$name` is a Reference in both languages, and a quoted string is always text (`corpus/edl/references.json`).
- **All-or-nothing Builds and Migrations:**
  - **Before:** a failed TypeScript Build or Migration left entities, names and a hash behind, and a refused value stayed pending. A TypeScript dry run skipped the writes, so it couldn't see a value the store would refuse, and never pruned.
  - **Now:** both languages roll back a failure or a dry run, and a dry run makes the whole Migration before rolling it back (`corpus/edl/rollback.json`).
- **References in a value a path leads to:**
  - **Before:** TypeScript left a Reference unresolved inside a list or map that `$name.component.property` led to, and stepped into a Reference as if it were a map.
  - **Now:** both resolve those References, and a path can't step into one (`corpus/edl/references.json`).
- **Saved EDL values:**
  - **Before:** a Migration compared `edl_value` with the World as text. A World built in one language and migrated in the other kept components with whole-number floats as if play had changed them.
  - **Now:** both compare JSON values.
- **Error kinds:** TypeScript gives a refused rename and a second Build their own codes, matching Elixir's `invalid_rename` and `already_built`.
