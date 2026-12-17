# Discrepancies

Where the TypeScript and Elixir implementations still behave differently. Each entry gives a minimal reproduction and the intended rule, where one is decided. Fixing an entry follows [ADR 0001](../docs/adr/0001-shared-behaviour-changes-every-implementation-in-one-pr.md): the rule, a corpus case and every implementation change in one PR, and the entry moves to [Resolved](#resolved).

Neither the extraction baseline nor the interchange corpus depends on an open entry. None of them loses data in a World file that both languages write and read. They show up when EDL or data goes beyond what the other language accepts.

Found by running both implementations side by side for [#5](https://github.com/odogono/odgn-ecs/issues/5).

## Open

### EDL

**E1. A name defined twice.**

- **Reproduction:** `entity a {} entity a {}`, including where an included file defines the name too, or `atom a {} entity a {}`.
- **Elixir:** fails with `duplicate_name`.
- **TypeScript:** builds both. The later entity takes the name, and the earlier one keeps none. An atom defined twice keeps its last definition.
- **Intended:** Elixir's behaviour. [Hero World ADR 0025](https://github.com/odogono/hero-world/blob/11d23159c8c2eb1efe4df7e713d2192ec3879844/docs/adr/0025-edl-files-include-base-edl-by-named-root.md) says a label the base already uses must fail.

**E2. A base atom that doesn't exist.**

- **Reproduction:** `entity e : nowhere {}`, or `atom a : nowhere {}`.
- **Elixir:** fails with `unknown_atom`.
- **TypeScript:** ignores the base.
- **Intended:** Elixir's behaviour, under Build's strict errors ([Hero World ADR 0007](https://github.com/odogono/hero-world/blob/11d23159c8c2eb1efe4df7e713d2192ec3879844/docs/adr/0007-a-build-is-a-migration-from-an-empty-world.md)). `impl/ts/ecs/src/edl/COMPONENT-DEFS.md` still describes TypeScript's behaviour.

**E3. A property the component doesn't have.**

- **Reproduction:** `entity a { described { name: "A" zz: 1 } }`.
- **Elixir:** fails with `store` (`has no property 'zz'`).
- **TypeScript:** drops `zz`. Its World layer removes unknown keys before the store sees them.
- **Intended:** refuse, as both stores do when called directly.

**E4. A float written to an `int` property.**

- **Reproduction:** `entity a { stats { hp: 2.0 } }`.
- **Elixir:** fails with `store`.
- **TypeScript:** stores `2`. Its parser reads `2.0` as the number 2.
- **Intended:** undecided. EDL could keep a literal's float-ness, or accept a whole-number float wherever an integer goes.

**E5. A property left out of a component defined in EDL.**

- **Reproduction:** `def o {` / `  x: string` / `  y: int` / `}` with `entity a { o { y: 1 } }`.
- **Elixir:** stores `x` as null. With `x: string not null`, it fails with `store`.
- **TypeScript:** stores `x` as `""`, and a missing `int` as `0`, even for `not null`.
- **Intended:** Elixir's behaviour. A column with no flag is optional, and a required one with no value is refused.
- **Also:** TypeScript's World layer fills a missing required property this way for any component (S7). The saved `edl_value` differs as a result.

**E6. Lenient Reference paths.**

- **Through a null value:**
  - **Reproduction:** `entity b { shape { x: null } }` with `entity a { shape { x: $b.shape.x.y } }`.
  - **TypeScript:** gives `null`.
  - **Elixir:** fails with `missing_property`.
- **A numeric step into a map:**
  - **Reproduction:** `$b.shape.x.0` where `x` is `{"0": 5}`.
  - **TypeScript:** gives `5`.
  - **Elixir:** fails, since an integer step needs a list.
- **Intended:** Elixir's behaviour.

**E7. Integers beyond 64 bits in EDL.**

- **Reproduction:** `entity a { shape { x: 12345678901234567890 } }`.
- **TypeScript:** rounds the number silently, to `12345678901234567000`.
- **Elixir:** raises an `ArgumentError` from SQLite instead of returning an EDL error. The savepoint is rolled back first.
- **Intended:** fail with `store`.

**E8. How errors are reported.**

- **Several errors:** TypeScript reports every resolution error in one `EDLExecutionError`. Elixir stops at the first. Cases compare the first error's kind.
- **Position:** an Elixir syntax error is placed at the start of the definition that failed, never at the column. TypeScript gives the line and column.

**E9. Text TypeScript changes before parsing a Build.**

- **What happens:** before Build and Migration parse, TypeScript removes blank lines and comments, line by line.
- **Blank lines:** a blank line inside a multi-line string is lost, so `"a⏎⏎b"` becomes `"a⏎b"`.
- **`#` in a string:** a `#` inside a single-quoted string starts a comment, so `'a#b'` fails to parse.
- **Elixir:** keeps both.
- **Intended:** Elixir's behaviour. Strings are kept as written.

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
- **Intended:** compare as numbers, as `edl_value` now does. Writing one form is a format question for [ADR 0002](../docs/adr/0002-the-storage-format-is-versioned-apart-from-the-packages.md).

**S4. Key order in `edl_value`.**

- **TypeScript:** sorts keys with `localeCompare`, so `a` comes before `B`.
- **Elixir:** sorts bytewise.
- **Effect:** the texts differ only for mixed-case or underscore keys. Values are compared as JSON, so neither counts as a change.

**S5. Time defaults.** `current_timestamp` and `current_time` resolve to milliseconds in TypeScript and microseconds in Elixir. `current_date` is the same in both.

**S6. Integer range in TypeScript.**

- **Reads:** TypeScript reads integers as JavaScript numbers, which lose precision beyond ±2<sup>53</sup> − 1.
- **Writes:** its `int` check accepts any whole-number double. One beyond 64 bits, such as `1e20`, is stored as a `REAL` in an `int` column.
- **Elixir:** accepts only integers, and reads them exactly.
- **Intended:** shared data stays within ±2<sup>53</sup> − 1, and TypeScript refuses an `int` outside it.

**S7. Filling a required property.**

- **TypeScript's World API:** fills a required property that has no default and no value with `""`, `0`, `false`, `[]` or the current time. The store itself, and Elixir, refuse.
- **Effect:** the same call can succeed in TypeScript and fail in Elixir.

**S8. Fractional World time.**

- **TypeScript:** stores `String(ms)`.
- **Elixir:** reads `world_time` with `String.to_integer`.
- **Effect:** a TypeScript Host that set a fractional World time would write a file Elixir can't read.
- **Intended:** World time is an integer, as the engines keep it.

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
