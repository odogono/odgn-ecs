# Storage

A World is one SQLite database ([Hero World ADR 0017](https://github.com/odogono/hero-world/blob/11d23159c8c2eb1efe4df7e713d2192ec3879844/docs/adr/0017-the-world-is-one-sqlite-database-with-one-writer.md)). This chapter is the contract every implementation keeps with a World file. A file written by one implementation opens in every other, and [`tools/interchange`](../tools/interchange) checks that in both directions.

The layout has no version number yet. [ADR 0002](../docs/adr/0002-the-storage-format-is-versioned-apart-from-the-packages.md) says how one will be added. Until then, the layout below is **the current layout**, and a file with no marker is in it.

Where the implementations still differ, [`discrepancies.md`](discrepancies.md) says how. A rule marked **(gap)** is one the libraries don't enforce yet.

## What a World file holds

| Object | Kind | Owner | Holds |
| --- | --- | --- | --- |
| `entities` | table | store | one row per entity |
| `ecs_components` | table | store | each Component Definition |
| `c_<component>` | table, one per component | store | the component's data, one row per entity that has it |
| `i_c_<component>_<property>` | index | store | an index on a Reference, or on an `index` property |
| `t_c_<component>_<property>` | trigger on `entities` | store | deletes the holders of a `cascade` Reference |
| `ecs_systems` | table | store | each System's last run |
| `edl_definition` component, `c_edl_definition` | component table | EDL | each entity's Definition name |
| `edl_deleted_name` | table | EDL | the names of entities deleted in play |
| `edl_definition_deleted` | trigger on `entities` | EDL | moves a deleted entity's name into `edl_deleted_name` |
| `edl_lineage` | table | EDL | each atom's and entity's bases |
| `edl_script_owner` | table | EDL | the atoms and entities that own a Script, and where it is |
| `edl_value` | table | EDL | what the EDL last set on each named entity |
| `edl_meta` | table | EDL | the EDL's hash |
| `ecs_engine_meta` | table | engine | World time |
| `ecs_engine_timers`, index `ecs_engine_timers_at` | table | engine | durable timers |
| `ecs_engine_waiting` | table | engine | inputs still waiting at the last commit |
| `ecs_meta` | table | TypeScript World only | the Frame loop's time, which the engine doesn't use. Other implementations leave it alone. |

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
```

**Entity ids.** An id is `INTEGER PRIMARY KEY` without `AUTOINCREMENT`, so a new entity gets the largest id plus one. Ids below the largest are never reused. When the entity with the largest id is deleted, its id is reused.

**A component table** has one typed column per property:

```sql
CREATE TABLE "c_stats" (eid INTEGER PRIMARY KEY REFERENCES entities(eid) ON DELETE CASCADE,
  "hp" INTEGER, "speed" REAL, "tags" TEXT)
```

- **Property columns** are created in the order the definition lists them. They have no `NOT NULL`, `DEFAULT` or `CHECK`. Whether a property is required, and its default, are kept in the definition and applied by the library when it writes (see [Defaults](#defaults)).
- **A `unique` property** is `UNIQUE`.
- **A `case_insensitive` property** is `COLLATE NOCASE`.
- **A Reference** (`eid`) also gets the clause `REFERENCES entities(eid) ON DELETE RESTRICT`, `SET NULL` or `CASCADE`, for `on_delete` `restrict`, `nullify` or `cascade`. Every Reference is indexed, as is every `index` property, unless it is `unique`.
- **A `cascade` Reference** also gets a `BEFORE DELETE` trigger on `entities`. When the entity it refers to is deleted, the trigger deletes the holder: the whole entity, not just its row.
- **Names:** component and property names match `[A-Za-z_][A-Za-z0-9_]*`. `id` and `eid` can't be property names.
- **Writing a component** upserts its row (`INSERT … ON CONFLICT(eid) DO UPDATE`). A write replaces the whole component: a property it leaves out takes its default, or null.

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

## Encodings

### Column types

Every implementation accepts the same thirteen types:

| Type | SQLite column | Written | Read |
| --- | --- | --- | --- |
| `int` | `INTEGER` | an integer | an integer |
| `eid` | `INTEGER`, with a foreign key | an entity's id | an id |
| `float` | `REAL` | any number, stored as a real | a number |
| `boolean` | `INTEGER` | `true` as `1`, `false` as `0` | `true` for `1`, else `false` |
| `json` | `TEXT` | any value but null, as JSON | the parsed value |
| `array` | `TEXT` | a list, as JSON | the parsed list |
| `string`, `email`, `enum`, `datetime`, `date`, `time`, `timestamp` | `TEXT` | a string, unchecked | the string |

- **Null:** a null property is SQL `NULL` in every type. A `json` property holding JSON `null` is stored as `NULL` too, so a null JSON value and an unset one read back alike.
- **Required properties:** an optional property may be null. A required one with no value and no default is refused.
- **Unknown properties:** the store refuses data with a property its definition doesn't have.
- **Floats:** JSON text may write a whole-number float as `2` or `2.0`. A reader must treat the two as the same number (see `edl_value` below).

### Component Definitions

`ecs_components.columns` holds a definition as JSON, with its keys sorted:

```json
{"buildable":false,"columns":[{"case_insensitive":false,"default":10,"index":true,"name":"hp","on_delete":"restrict","optional":false,"type":"int","unique":false}],"play_state":false}
```

Every column has all eight keys. `on_delete` is written for every column, including ones that aren't References.

Readers also accept the older forms:

- a bare JSON array of columns, from before `play_state`;
- columns missing `buildable`, `play_state`, `index`, `case_insensitive` or `on_delete`, which read as `false` or `restrict`.

**Redefining a component:** if the new definition's JSON equals the stored one, nothing happens. Otherwise compatible changes are made in place, and the row is rewritten. The compatible changes are:

- adding a column that is optional or has a default;
- dropping a column;
- making a column optional;
- making a column required where it has a default, which fills the nulls;
- changing `unique` or `case_insensitive`, which rebuilds the table, unless its data breaks the new rule.

Anything else is refused as `incompatible_change`, and the World is left as it was. That includes:

- changing a column's type;
- making a column required with no default.

A World must therefore be opened with definitions its file can follow. A World that the pre-extraction TypeScript wrote stores every Reference optional: open it with the Reference declared optional.

### Defaults

- **Where a default lives:** in the definition (`default`), never in SQL.
- **On write:** it is applied when a write leaves the property out. An explicit null is kept: it is refused if the property is required.
- **On a definition change:** when a column is added, or made required, its default fills the column.
- **Time defaults:** `current_timestamp`, `current_date` and `current_time` are resolved when the row is written, to UTC ISO-8601 text.

### Other values

| Where | Encoding |
| --- | --- |
| `edl_value.value` | JSON with keys sorted. Readers compare a saved value with the World's as JSON values, not text: key order, and `2` against `2.0`, don't count as changes. |
| `edl_lineage.bases` | a JSON array of names, `["room"]`, `[]` |
| `ecs_engine_meta.world_time` | an integer as decimal text, `"3000"` |
| `ecs_engine_timers.args` | the arguments as a NorthTalk list Value, encoded as NorthTalk encodes Values: `[5,"loud"]` |
| `ecs_meta.time` (TypeScript only) | a JSON number |

## Units and ranges

| Quantity | Unit | Origin |
| --- | --- | --- |
| World time, `ecs_engine_meta.world_time` | integer milliseconds | 0 when the World starts. World time moves only when the Host moves it, never with the wall clock. |
| A System's interval and `ecs_systems.last_run` | milliseconds of World time, as the engine runs Systems | |
| A timer's `at` | integer **microseconds** since the Unix epoch | World time 0 is 2000-01-01T00:00:00Z. World time 6500 ms is `946684806500000`. |
| Time defaults | UTC ISO-8601 text | the wall clock |

**Integers** are 64-bit signed in the file. TypeScript reads them as JavaScript numbers, which are exact only to ±2<sup>53</sup> − 1. **(gap)** A value outside that range loses precision in TypeScript, so shared data must stay inside it. Timer instants do, until the year 2255.

**Floats** are IEEE doubles. **Text and JSON** have no limit but SQLite's.

## What isn't in the file

These belong to a connection. They are made again on every open, and a closed World file never holds them.

- **Change tracking:** a `TEMP` table, `ecs_changes`, filled by `TEMP` triggers on each component table. A reopened World's change set is empty.
- **Savepoints and transactions:** a Step's, a Segment's, a Migration's, and those of `define` and `put_many`.
- **Connection settings:** `PRAGMA foreign_keys = ON` and `recursive_triggers = ON`. Every opener must set both, or References and cascades don't hold.
- **Memory:** pending writes and caches, the adapter's Runs and the engine's Waiting inputs. A restart keeps only what the last commit wrote.

A World is exchanged as a **closed** file, or as a consistent export of one, such as a browser Worker's save. `journal_mode` and `page_size` are a file's own: Bun and Elixir write WAL files, and sqlite-wasm in OPFS writes rollback-journal files. Any of them may open the others'.

## Upgrades

An implementation that opens an older World brings it up to date in place, without a version marker:

- **Definitions** in an older JSON form are read as above.
- **Component tables made before References had foreign keys** are rebuilt with them. This is refused while a Reference points at an entity that doesn't exist.
- **Indexes and cascade triggers** a newer definition needs are created when it is defined.
- **Old timer entities** (Elixir only): the engine moves `talk_timer` entities into `ecs_engine_timers` ([Hero World ADR 0022](https://github.com/odogono/hero-world/blob/11d23159c8c2eb1efe4df7e713d2192ec3879844/docs/adr/0022-the-engine-owns-its-tables.md)). The TypeScript engine came later, and no World it ran has them.
- **An old name table** (Elixir only): EDL moves an `edl_definition_name` table into the `edl_definition` component, and the names of deleted entities into `edl_deleted_name`. It then drops the old table.

Hero World keeps its own application tables' migrations. A World in today's layout needs none of these upgrades.
