# Storage

The SQLite backend holds a World in one SQLite database ([Hero World ADR 0017](https://github.com/odogono/hero-world/blob/11d23159c8c2eb1efe4df7e713d2192ec3879844/docs/adr/0017-the-world-is-one-sqlite-database-with-one-writer.md)), which is also the portable World file ([ADR 0004](../docs/adr/0004-separate-worlds-from-storage-backends.md#moving-a-world-between-backends)). This chapter is the contract every implementation keeps with a World file: its tables, encodings and ranges. How the Store behaves, whatever the backend, is in [`store.md`](store.md). A file written by one implementation opens in every other, and [`tools/interchange`](../tools/interchange) checks that in both directions.

The layout below is **format 2**. A file names its format in its header ([The format](#the-format)), apart from the packages' versions ([ADR 0002](../docs/adr/0002-the-storage-format-is-versioned-apart-from-the-packages.md)).

Where the implementations still differ, [`discrepancies.md`](discrepancies.md) says how. A rule marked **(gap)** is one the libraries don't enforce yet.

## The format

A World file's format is `PRAGMA user_version`, its **marker**, a positive integer. The format moves only when the layout does. `application_id` is left at 0.

| Marker                   | Tables                                  | The file is                                                                                                                    | Opening it                                 |
| ------------------------ | --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------ |
| 0                        | neither `entities` nor `ecs_components` | a new World. Any tables it holds are a Host's.                                                                                 | makes the World in the current format      |
| 0                        | either of them                          | format 1, unmarked: every World written before the marker. A file with only one of them is a World whose making was cut short. | marks it, and makes the other              |
| the current format       | any                                     | current                                                                                                                        | opens it as it is                          |
| below the current format | any                                     | older                                                                                                                          | upgrades it, one format at a time          |
| above the current format | any                                     | newer                                                                                                                          | refuses it, with a `newer_format` error    |
| below 0                  | any                                     | invalid: no format has a negative marker                                                                                       | refuses it, with an `invalid_format` error |

The current format is 2. A marker of 0 with no tables is the only empty case: a file with a higher marker and no tables is still newer.

**Opening a file** runs in this order:

1. It reads the marker. A newer or invalid file is refused before anything is written to it. A newer file's error message names both formats, as `format 3` and `format 2`. A marker that can't be read, as in a file that isn't SQLite or is locked, is an error too.
2. It validates any Host-supplied World ID (`invalid_value` if not a valid UUID).
3. It sets the connection's settings.
4. In one transaction, it makes the tables the World lacks, reads every Component Definition, upgrades older formats in place (creating the format 2 tables and generating or preserving `ecs_world_meta.world_id`), and, as the transaction's last statement, sets `user_version` to 2 when it was below 2. A read-only connection leaves the file unchanged.
5. Only then does a writer set the journal mode, such as WAL, as that writes the file's header.

If any step fails, such as on a definition that can't be read (`invalid_component`) or a mismatched World ID (`invalid_value`), the transaction rolls back and the opener closes its connection. The file keeps its marker, its journal mode, its tables and its rows.

**Asking first:** a Host can read a file's format without writing to it, to back the file up before an upgrade, or to report a newer file without trying to open it. It reports the file's format (null for a new World), whether the file is marked, the status (`new`, `current`, `older` or `newer`) and the newest format the library knows:

- TypeScript: `storageFormat(db)`, from `@odgn/ecs/store`, over a connection such as `createDatabase({ path, readonly: true, type })`. On Bun, a read-only connection to a closed WAL file with no `-shm` beside it, such as a copied backup, reads a read-only copy of the file in memory. sqlite-wasm opens it read-only, and doesn't create a missing file.
- Elixir: `OdgnEcs.storage_format(path)`, which opens the file read-only. A path that doesn't exist is a new World. A file that can't be read is an error tuple.

**An upgrade step** goes from format N to N + 1 inside one transaction, and sets `user_version` to N + 1 as its last statement, so a step that fails leaves the file at N. Upgrading format 1 (marked or unmarked) to format 2 creates `ecs_world_meta`, `ecs_host_collections`, `ecs_host_items_string` and `ecs_host_items_int`, generates a fresh UUIDv4 World ID in `ecs_world_meta`, preserves all existing entities, components, Systems, EDL history, engine state and Host tables, and sets `user_version = 2` last. (`ecs_engine_receipts` is owned by the engine and created lazily with the other engine tables.) Two copies of a format 1 file upgraded independently receive distinct World IDs. A copy made after the upgrade shares the ID (counting as a Restore until explicitly forked; a Fork receives a new World ID). Hosts must back up format 1 files before opening them for upgrade (use `storageFormat` / `OdgnEcs.storage_format/1` to detect `status: older`). Older releases that only know format 1 cannot roll back or open format 2 files and refuse them with `newer_format`. A read-only connection leaves a format 1 file unchanged (and cannot assign or persist a World ID; `worldId` is `""` until opened read-write to upgrade, and passing a `worldId` on read-only open of a format 1 file fails with `invalid_value`). A format change brings its step to every implementation, and a corpus fixture of the older format, in one PR ([ADR 0002](../docs/adr/0002-the-storage-format-is-versioned-apart-from-the-packages.md)).

[`corpus/format`](../corpus/format) holds the cases for opening, marking and upgrading a World file; Host collections and Step receipts are in [`corpus/host`](../corpus/host) and [`corpus/steps`](../corpus/steps). [`corpus/README.md`](../corpus/README.md) lists every suite and its runners.

## What a World file holds

| Object                                            | Kind                     | Owner                 | Holds                                                                                                                                                       |
| ------------------------------------------------- | ------------------------ | --------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `entities`                                        | table                    | store                 | one row per entity                                                                                                                                          |
| `ecs_components`                                  | table                    | store                 | each Component Definition                                                                                                                                   |
| `c_<component>`                                   | table, one per component | store                 | the component's data, one row per entity that has it                                                                                                        |
| `i_c_<component>_<property>`                      | index                    | store                 | an index on a Reference, or on an `index` property                                                                                                          |
| `t_c_<component>_<property>`                      | trigger on `entities`    | store                 | deletes the holders of a `cascade` Reference                                                                                                                |
| `ecs_systems`                                     | table                    | store                 | each System's last run                                                                                                                                      |
| `ecs_world_meta`                                  | table                    | store                 | World identity (`world_id`, canonical lowercase UUID)                                                                                                       |
| `ecs_host_collections`                            | table                    | store                 | declared Host collections and their key type (`string` or `int`)                                                                                            |
| `ecs_host_items_string`                           | table                    | store                 | string-keyed Host collection entries (JSON values, ordered by UTF-8 bytes)                                                                                  |
| `ecs_host_items_int`                              | table                    | store                 | integer-keyed Host collection entries (JSON values, ordered numerically)                                                                                    |
| `ecs_engine_receipts`                             | table                    | engine                | transactional Step receipts keyed by Idempotency key                                                                                                        |
| `edl_definition` component, `c_edl_definition`    | component table          | EDL                   | each entity's Definition name                                                                                                                               |
| `edl_deleted_name`                                | table                    | EDL                   | the names of entities deleted in play                                                                                                                       |
| `edl_definition_deleted`                          | trigger on `entities`    | EDL                   | moves a deleted entity's name into `edl_deleted_name`                                                                                                       |
| `edl_lineage`                                     | table                    | EDL                   | each atom's and entity's bases                                                                                                                              |
| `edl_script_owner`                                | table                    | EDL                   | the atoms and entities that own a Script, and where it is                                                                                                   |
| `edl_value`                                       | table                    | EDL                   | what the EDL last set on each named entity                                                                                                                  |
| `edl_meta`                                        | table                    | EDL                   | the EDL's hash                                                                                                                                              |
| `ecs_engine_meta`                                 | table                    | engine                | World time                                                                                                                                                  |
| `ecs_engine_timers`, index `ecs_engine_timers_at` | table                    | engine                | durable timers                                                                                                                                              |
| `ecs_engine_waiting`                              | table                    | engine                | inputs still waiting at the last commit                                                                                                                     |
| `ecs_meta`                                        | table                    | TypeScript World only | the Frame loop's time, which the engine doesn't use. Elixir inspects it during transfer without writing it (see [S1](discrepancies.md#storage-and-values)). |

The adapter creates nothing in the file.

### Names a library owns

A library owns these names, and creates its objects with them as needed:

- the tables above;
- every name that starts `c_`, `i_c_`, `t_c_`, `ecs_` or `edl_`.

**A Host's own tables** live beside them, under names of its own, such as `host_outbox` or `mua_outbox`. No library reads, changes or drops a table it doesn't own. Opening, defining components, building, migrating and running the engine all leave a Host's tables as they were. A Host table under a library's name is **(gap)** not detected: `CREATE TABLE IF NOT EXISTS` adopts it.

## The tables

Every fixed table is created with `CREATE TABLE IF NOT EXISTS`, so opening a World creates what it lacks.

### The store

```sql
CREATE TABLE entities (eid INTEGER PRIMARY KEY);
CREATE TABLE ecs_components (name TEXT PRIMARY KEY, columns TEXT NOT NULL);
CREATE TABLE ecs_systems (name TEXT PRIMARY KEY, last_run INTEGER NOT NULL);
CREATE TABLE ecs_world_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE ecs_host_collections (
  name TEXT PRIMARY KEY,
  key_type TEXT NOT NULL CHECK (key_type IN ('string', 'int'))
);
CREATE TABLE ecs_host_items_string (
  collection TEXT NOT NULL REFERENCES ecs_host_collections (name) ON DELETE CASCADE,
  key TEXT NOT NULL,
  value TEXT NOT NULL,
  PRIMARY KEY (collection, key)
);
CREATE TABLE ecs_host_items_int (
  collection TEXT NOT NULL REFERENCES ecs_host_collections (name) ON DELETE CASCADE,
  key INTEGER NOT NULL,
  value TEXT NOT NULL,
  PRIMARY KEY (collection, key)
);
```

- **World ID (`ecs_world_meta`):** holds `key = 'world_id'` with the World's canonical lowercase RFC 4122 UUID. Preserved across reopening, EDL Migration and Restore; a Fork receives a new World ID.
- **Host collections (`ecs_host_collections`, `ecs_host_items_string`, `ecs_host_items_int`):** each collection declares `key_type` as `'string'` or `'int'`. `value` is JSON text (`"null"` for a stored `null`, distinct from a missing key). String keys order by SQLite's default `BINARY` (UTF-8 byte) collation; integer keys order numerically within ±(2<sup>53</sup> − 1).

**Entity ids.** The `eid` column is an `INTEGER PRIMARY KEY` without `AUTOINCREMENT`. The [Store](store.md#entities) supplies each ID and keeps its allocation counter outside the World file.

**A component table** has one typed column per property:

```sql
CREATE TABLE "c_stats" (eid INTEGER PRIMARY KEY REFERENCES entities(eid) ON DELETE CASCADE,
  "hp" INTEGER, "speed" REAL, "tags" TEXT)
```

- **Property columns** are created in the order the definition lists them. They have no `NOT NULL`, `DEFAULT` or `CHECK`. Whether a property is required, and its default, are kept in the definition and applied by the library when it writes (see [Defaults](#defaults)).
- **A `unique` property** is `UNIQUE`.
- **A `case_insensitive` property** is `COLLATE NOCASE`.
- **A Reference** (`eid`) also gets the clause `REFERENCES entities(eid) ON DELETE RESTRICT`, `SET NULL` or `CASCADE`, for `on_delete` `restrict`, `nullify` or `cascade`. Every Reference is indexed, as is every `index` property, unless it is `unique`.
- **A `cascade` Reference** also gets a `BEFORE DELETE` trigger on `entities`. When the entity it refers to is deleted, the trigger deletes the holder: the whole entity, not just its row. Redefining a component drops the previous definition's cascade triggers before changing or rebuilding the table, then creates triggers for the new definition's `cascade` References.
- **Writing a component** upserts its row (`INSERT … ON CONFLICT(eid) DO UPDATE`), replacing the whole component as [`store.md`](store.md#writing-and-reading-components) says.

### EDL

```sql
CREATE TABLE edl_lineage (kind TEXT NOT NULL, name TEXT NOT NULL, bases TEXT NOT NULL, PRIMARY KEY (kind, name));
CREATE TABLE edl_script_owner (kind TEXT NOT NULL, name TEXT NOT NULL, src TEXT NOT NULL, PRIMARY KEY (kind, name));
CREATE TABLE edl_deleted_name (name TEXT PRIMARY KEY, eid INTEGER NOT NULL);
CREATE TABLE edl_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE edl_value (eid INTEGER NOT NULL, component TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY (eid, component));
CREATE TRIGGER edl_definition_deleted BEFORE DELETE ON entities BEGIN
  INSERT OR REPLACE INTO edl_deleted_name (name, eid)
  SELECT name, eid FROM c_edl_definition WHERE eid = OLD.eid; END;
```

- **Definition names:** the component `edl_definition` has one property, `name`, a required, unique string.
- **`edl_lineage`:** `kind` is `atom` or `entity`. `name` is the atom's name, or the entity's id as decimal text. `bases` is a JSON array of atom names.
- **`edl_script_owner`:** `src` is the Script's path, resolved against the EDL that names it.
- **`edl_value`:** the JSON of each component the EDL last set on a named entity, normalised as it would be stored. Every property is present, null where unset.
- **`edl_meta`:** holds one key, `hash`: the lowercase hex SHA-256 of the EDL source, followed by each included file's source, joined by newlines.

The EDL tables have no foreign keys. Their rows for a deleted entity stay, as `edl_deleted_name` needs them to.

### The engine

```sql
CREATE TABLE ecs_engine_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE ecs_engine_waiting (id INTEGER PRIMARY KEY, actor INTEGER, input TEXT NOT NULL);
CREATE TABLE ecs_engine_receipts (key TEXT PRIMARY KEY, world_time INTEGER NOT NULL, result TEXT);
CREATE TABLE ecs_engine_timers (
  id INTEGER PRIMARY KEY,
  owner INTEGER NOT NULL REFERENCES entities (eid) ON DELETE CASCADE,
  script TEXT NOT NULL,
  name TEXT NOT NULL,
  at INTEGER NOT NULL,
  message TEXT NOT NULL,
  args TEXT NOT NULL,
  UNIQUE (owner, script, name)
);
CREATE INDEX ecs_engine_timers_at ON ecs_engine_timers (at);
```

- **`ecs_engine_meta`** holds one key, `world_time`.
- **A timer** is scoped to its owner, script name and own name. Storing one with the same three replaces it. Deleting the owner deletes its timers.
- **A waiting input** is recorded only while its Run hasn't ended at a commit. A restarted Host takes these rows and tells each `actor` its input was abandoned. The Run itself is not kept ([Hero World ADR 0014](https://github.com/odogono/hero-world/blob/11d23159c8c2eb1efe4df7e713d2192ec3879844/docs/adr/0014-a-restart-keeps-timers-and-abandons-waiting-scripts.md)).
- **A Step receipt (`ecs_engine_receipts`)** stores the Step's Idempotency `key` (UTF-8 `TEXT`), the committed `world_time` (`INTEGER` ms), and `result`: SQL `NULL` when no Host result was supplied, or canonical JSON text (`"null"` for a stored JSON `null`).

## Encodings

### Column types

The [types](store.md#types) are stored like this:

| Type                                                               | SQLite column                 | Written                       | Read                         |
| ------------------------------------------------------------------ | ----------------------------- | ----------------------------- | ---------------------------- |
| `int`                                                              | `INTEGER`                     | an integer                    | an integer                   |
| `eid`                                                              | `INTEGER`, with a foreign key | an entity's id                | an id                        |
| `float`                                                            | `REAL`                        | any number, stored as a real  | a number                     |
| `boolean`                                                          | `INTEGER`                     | `true` as `1`, `false` as `0` | `true` for `1`, else `false` |
| `json`                                                             | `TEXT`                        | any value but null, as JSON   | the parsed value             |
| `array`                                                            | `TEXT`                        | a list, as JSON               | the parsed list              |
| `string`, `email`, `enum`, `datetime`, `date`, `time`, `timestamp` | `TEXT`                        | a string, unchecked           | the string                   |

- **Null:** a null property is SQL `NULL` in every type. A `json` property holding JSON `null` is stored as `NULL` too, so a null JSON value and an unset one read back alike.
- **Floats:** JSON text may write a whole-number float as `2` or `2.0`. A reader must treat the two as the same number (see `edl_value` below).

### Component Definitions

`ecs_components.columns` holds a definition as JSON, with its keys sorted:

```json
{
  "buildable": false,
  "columns": [
    {
      "case_insensitive": false,
      "default": 10,
      "index": true,
      "name": "hp",
      "on_delete": "restrict",
      "optional": false,
      "type": "int",
      "unique": false
    }
  ],
  "play_state": false
}
```

Every column has all eight keys. `on_delete` is written for every column, including ones that aren't References.

Readers also accept the older forms:

- a bare JSON array of columns, from before `play_state`;
- columns missing `buildable`, `play_state`, `index`, `case_insensitive` or `on_delete`, which read as `false` or `restrict`.

**Redefining a component** follows [`store.md`](store.md#redefinition). If the new definition's JSON equals the stored one, nothing happens. Otherwise the compatible changes are made to the component table in place, and the `ecs_components` row is rewritten. Changing `unique` or `case_insensitive`, or dropping a `unique` or `eid` property, rebuilds the table.

A World must therefore be opened with definitions its file can follow. A World that the pre-extraction TypeScript wrote stores every Reference optional: open it with the Reference declared optional.

### Defaults

A default lives in the definition (`default`), never in SQL. The library applies it when it writes a row, as [`store.md`](store.md#writing-and-reading-components) says, and fills a column with it when the column is added or made required.

### Other values

| Where                             | Encoding                                                                                                                                                  |
| --------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `edl_value.value`                 | JSON with keys sorted. Readers compare a saved value with the World's as JSON values, not text: key order, and `2` against `2.0`, don't count as changes. |
| `edl_lineage.bases`               | a JSON array of names, `["room"]`, `[]`                                                                                                                   |
| `ecs_engine_meta.world_time`      | an integer as decimal text, `"3000"`                                                                                                                      |
| `ecs_engine_timers.args`          | the arguments as a NorthTalk list Value, encoded as NorthTalk encodes Values: `[5,"loud"]`                                                                |
| `ecs_meta.time` (TypeScript only) | a JSON number                                                                                                                                             |

## Units and ranges

| Quantity                                       | Unit                                                                                                          | Origin                                                                                            |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| World time, `ecs_engine_meta.world_time`       | integer milliseconds, `0` to `8,060,514,454,740`                                                              | 0 when the World starts. World time moves only when the Host moves it, never with the wall clock. |
| A System's interval and `ecs_systems.last_run` | milliseconds of World time, as the engine runs Systems                                                        |                                                                                                   |
| A timer's `at`                                 | integer **microseconds** since the Unix epoch, at most `9,007,199,254,740,000` (within ±(2<sup>53</sup> − 1)) | World time 0 is 2000-01-01T00:00:00Z. World time 6500 ms is `946684806500000`.                    |
| Time defaults                                  | UTC ISO-8601 text                                                                                             | the wall clock                                                                                    |

**World time and timer instants** are capped at `8,060,514,454,740` ms (`9,007,199,254,740,000` µs since the Unix epoch, falling in the year 2255), the last whole World millisecond whose timer instant stays within ±(2<sup>53</sup> − 1) ([ADR 0014](../docs/adr/0014-keep-shared-integers-within-the-safe-range.md)). In JavaScript a whole float such as `5.0` is the same number as `5` and is accepted, while Elixir distinguishes floats from integers and refuses `5.0`. A file that already holds a fractional, negative, non-numeric or out-of-range `ecs_engine_meta.world_time` gets no tolerance: opening the file succeeds, and reading World time, starting the engine or inspecting clocks refuses it with the language's argument error. The TypeScript Frame time in `ecs_meta` is a separate clock and stays fractional.

**Integers** are 64-bit signed in SQLite, but shared integers are bounded to `−9,007,199,254,740,991..9,007,199,254,740,991` (`±(2^53 − 1)`, [ADR 0014](../docs/adr/0014-keep-shared-integers-within-the-safe-range.md)). Both Stores refuse writes outside that range with `invalid_value` in `int` and `eid` columns and nested anywhere in `json` and `array` columns, accept whole-number floats such as `2.0` in `int` and `eid` columns and store them as integers, and leave `float` columns exempt (accepting any finite IEEE double). Timer instants stay within the same safe range until the year 2255.

Existing files holding larger values keep format 2 and are not upgraded automatically:

- Opening the World still succeeds.
- Elixir keeps reading an exact 64-bit SQLite `INTEGER` beyond `±(2^53 − 1)` (including during `OdgnEcs.snapshot/2`), but writing it into a new World — including via `OdgnEcs.restore/3` or `OdgnEcs.fork/3` — fails with `invalid_value` until the value is brought within `±(2^53 − 1)`.
- TypeScript refuses to read a component whose `int`, `eid`, `json`, or `array` column holds an integer outside `±(2^53 − 1)`, throwing `StoreError('invalid_value')` instead of returning a rounded number.
- Both languages refuse to read a SQLite `REAL` stored in an `int` or `eid` column, reporting `invalid_value` (with `OdgnEdl.migrate/3` returning `{:error, %OdgnEdl.Error{kind: :ecs}}` and `OdgnEcs.snapshot/2` returning `{:error, %OdgnEcs.Error{kind: :invalid_value}}` in Elixir).

**Floats** are IEEE doubles. **Text and JSON** have no limit but SQLite's.

## What isn't in the file

These belong to a connection. They are made again on every open, and a closed World file never holds them.

- **Change tracking:** a `TEMP` table, `ecs_changes`, filled by `TEMP` triggers on each component table. A reopened World's change set is empty.
- **Savepoints and transactions:** a Step's, a Segment's, a Migration's, and those of `define` and `put_many`.
- **Connection settings:** `PRAGMA foreign_keys = ON` and `recursive_triggers = ON`. Every opener must set both, or References and cascades don't hold.
- **Memory:** pending writes and caches, the adapter's Runs and the engine's Waiting inputs. A restart keeps only what the last commit wrote.

A World is exchanged as a **closed** file, or as a consistent export of one, such as a browser Worker's save. `journal_mode` and `page_size` are a file's own: Bun and Elixir write WAL files, and sqlite-wasm in OPFS writes rollback-journal files. Any of them may open the others'.

## Format 1's tolerances

Format 1 also covers the shapes Worlds took before the marker. An implementation brings them up to date in place, and the file stays format 1:

- **Definitions** in an older JSON form are read as above.
- **Component tables made before References had foreign keys** are rebuilt with them. This is refused while a Reference points at an entity that doesn't exist.
- **Indexes and cascade triggers** a newer definition needs are created when it is defined.
- **Old timer entities** (Elixir only): the engine moves `talk_timer` entities into `ecs_engine_timers` ([Hero World ADR 0022](https://github.com/odogono/hero-world/blob/11d23159c8c2eb1efe4df7e713d2192ec3879844/docs/adr/0022-the-engine-owns-its-tables.md)). The TypeScript engine came later, and no World it ran has them.
- **An old name table** (Elixir only): EDL moves an `edl_definition_name` table into the `edl_definition` component, and the names of deleted entities into `edl_deleted_name`. It then drops the old table.

Hero World keeps its own application tables' migrations. A World in today's layout needs none of these upgrades. Those that only Elixir makes are listed with their format in [`discrepancies.md`](discrepancies.md#upgrades-only-one-implementation-makes).
