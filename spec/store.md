# The Store

The Store is the set of operations a Host uses to query and change a World. This chapter gives the rules every storage backend keeps, whatever holds the World's state. How the SQLite backend lays a World out in a file is in [`storage.md`](storage.md).

[ADR 0004](../docs/adr/0004-separate-worlds-from-storage-backends.md) separates Worlds from storage backends. [ADR 0005](../docs/adr/0005-the-store-backend-contract-is-synchronous-and-checks-before-the-backend.md) divides the work: the Store checks definitions, values and queries the same way for every backend, and each backend carries out References, queries, Change sets and transactions itself. Each backend must give the results and errors below. The contract a backend implements is `StoreBackend` in TypeScript (`@odgn/ecs/experimental/store`) and the `OdgnEcs.Store` behaviour in Elixir. Both are experimental until third-party backends are supported. The store suites in [`corpus/`](../corpus) state these rules as cases, and every backend runs them; [`corpus/README.md`](../corpus/README.md) lists the suites and their runners.

## Opening a World

- **Default:** opening a World with no backend or path (`openStore()` / `createWorld(defs)` in TypeScript, `OdgnEcs.open/0` or `OdgnEcs.open/1` with options in Elixir) creates a fresh, private in-memory World with no SQLite connection. Simultaneous memory Worlds are isolated from one another.
- **Lifetime:** closing a memory World discards its state. On Elixir, its state is also discarded automatically when the process that opened it exits.
- **Explicit SQLite:** SQLite drivers, raw SQL predicates, connection access, and SQLite file helpers live in the optional `@odgn/ecs-sqlite` (TypeScript) and `odgn_ecs_sqlite` (Elixir) packages. With SQLite configured (`registerSqliteBackend()` or `sqliteBackend(db)` in TypeScript, `odgn_ecs_sqlite` loaded in Elixir), passing a path (including `:memory:`) or explicit SQLite options selects SQLite.
- **Unavailable backend:** requesting a backend that is not installed or configured fails with `unavailable_backend` rather than falling back to memory.
- **World ID:** every World has a stable canonical lowercase UUID (`worldId(store)` / `world.worldId` in TypeScript, `OdgnEcs.world_id/1` in Elixir). The Host may supply one at creation (`invalid_value` if not a valid UUID or if it conflicts with an existing persisted ID); otherwise a fresh UUIDv4 is generated. Reopening, EDL Migration and Restore preserve the ID; a Fork receives a new ID.

Where the implementations still differ, [`discrepancies.md`](discrepancies.md) says how.

## Entities

- **An Entity ID** is a positive integer identifying a live Entity in the World.
- **Automatic creation** allocates the next integer after the greatest ID seen by this open Store ([ADR 0008](../docs/adr/0008-allocate-entity-ids-for-the-open-store.md)). Opening seeds the counter from the largest live Entity ID, or zero if there are none. At 9,007,199,254,740,991, creation fails with `invalid_value` and leaves the World unchanged.
- **Deletion and rollback** never lower the counter. Every successful creation consumes its ID, even inside a rolled-back savepoint or Step, with or without a Handle. Closing discards the counter. Reopening can therefore reuse a deleted ID.
- **Explicit insertion** is internal to Restore, Fork and TypeScript World JSON import. It preserves the supplied Entity ID and raises the counter if the ID is higher. This applies even if the insertion later rolls back. Inserting a replacement does not revive [retired Handles](engine.md#entity-lifetime-in-a-script-group).
- **Advancing the allocation floor** (`advanceEntityIdFloor(store, minId)` in TypeScript, `OdgnEcs.Store.advance_entity_id_floor(world, min_id)` / `OdgnEcs.advance_entity_id_floor(world, min_id)` in Elixir) raises the open Store's allocation counter to at least `minId`, so the next automatic creation allocates at least `minId + 1`. `minId` must be an integer between `0` and `9,007,199,254,740,991` inclusive; any other value fails with `invalid_value` and leaves the Store unchanged. Advancing the floor never lowers the counter, creates no Entity, records no Change set entry, does not prevent the World from being an Empty World, and survives transaction and savepoint rollback. Closing the Store discards the counter as usual; the World file format is unchanged.
- **Deleting one** removes all its components, then applies the [Reference actions](#references) of everything that refers to it.
- **Listing entities** gives every entity in the World in ascending id order.

## Component Definitions

A definition has a name and a list of properties (columns). A component name and a property name each match `[A-Za-z_][A-Za-z0-9_]*`. A name that doesn't is `invalid_component`. `id` and `eid` can't be property names: `reserved_column`.

A property has a type and these options:

| Option             | Default    | Meaning                                                           |
| ------------------ | ---------- | ----------------------------------------------------------------- |
| `optional`         | `true`     | it may be null                                                    |
| `default`          | none       | the value a write that leaves the property out takes              |
| `unique`           | `false`    | no two entities hold the same non-null value                      |
| `case_insensitive` | `false`    | text compares ignoring ASCII case, in queries and for `unique`    |
| `index`            | `false`    | a hint that queries filter on it. It changes no result            |
| `on_delete`        | `restrict` | for an `eid` property, what deleting the entity it refers to does |

### Types

Every backend accepts the same thirteen types:

| Type                                                               | Written                                                          | Read              |
| ------------------------------------------------------------------ | ---------------------------------------------------------------- | ----------------- |
| `int`                                                              | an integer (or whole-number float) in ±(2<sup>53</sup> − 1)      | an integer        |
| `eid`                                                              | an entity's id (or whole-number float) in ±(2<sup>53</sup> − 1)  | an id             |
| `float`                                                            | any finite number                                                | a number          |
| `boolean`                                                          | `true` or `false`                                                | `true` or `false` |
| `json`                                                             | any JSON value whose whole numbers stay in ±(2<sup>53</sup> − 1) | the value         |
| `array`                                                            | a list whose whole numbers stay in ±(2<sup>53</sup> − 1)         | the list          |
| `string`, `email`, `enum`, `datetime`, `date`, `time`, `timestamp` | a string, unchecked                                              | the string        |

A value of the wrong type is `invalid_value`. A `json` property holding JSON `null` reads back as null, the same as one that is unset.

Shared integers must stay within `−9,007,199,254,740,991..9,007,199,254,740,991` (`±(2^53 − 1)`, [ADR 0014](../docs/adr/0014-keep-shared-integers-within-the-safe-range.md)). Both Stores refuse whole numbers outside that range as `invalid_value` in `int` and `eid` properties and nested anywhere in `json` and `array` properties. Whole-number floats such as `2.0` are accepted in `int` and `eid` properties and stored as integers. `float` properties accept any finite IEEE double and are exempt from the safe-integer range. See [`storage.md`](storage.md#units-and-ranges) for reading legacy World files that already hold larger integers or `REAL` values in `int` or `eid` columns.

### Redefinition

Defining a component under a name it already has redefines it. If the new definition equals the old one, nothing happens. Otherwise the compatible changes are made to every entity that has the component:

- adding a property that is optional or has a default, and isn't `unique`. Existing components read it as its default, or null;
- dropping a property;
- making a property optional;
- making a property required when it has a default. Its nulls become the default before the Store checks uniqueness under the resulting definition, even when the uniqueness rule stays the same;
- changing `unique` or `case_insensitive`, provided the resulting values satisfy the new rule;
- changing `default`. Existing values stay as they are, and later writes take the new default;
- changing `index` or `on_delete`.

Anything else is `incompatible_change`, and the World stays as it was. That includes:

- changing a property's type;
- adding a `unique` property, even an optional one;
- making a property required with no default;
- making a property unique while two entities hold the same value.

## Component catalogue

A [Component catalogue](../GLOSSARY.md#the-store) is a versioned JSON file listing the Component Definitions a Host supplies to its Worlds, so authoring tools can check EDL without running Host code. Both languages export the same definitions to identical UTF-8 bytes, allowing a Host to commit the file and compare it as text against a fresh export in its tests.

### Format (version 1)

```json
{
  "version": 1,
  "components": [
    {
      "name": "stats",
      "play_state": false,
      "buildable": false,
      "columns": [
        {
          "name": "hp",
          "type": "int",
          "optional": false,
          "unique": false,
          "default": 10,
          "index": false,
          "case_insensitive": false,
          "on_delete": "restrict"
        }
      ]
    }
  ]
}
```

- **Canonical layout:** UTF-8 with LF (`\n`) line endings, 2-space indentation, `": "` between keys and values, `[]` for empty arrays, `{}` for empty objects, and a single trailing newline (`\n`).
- **Top-level keys:** `"version"` (integer `1`), then `"components"`.
- **Component order:** `"components"` is sorted by `"name"` in ascending UTF-8 byte order (Unicode code-point order).
- **Component keys:** `"name"`, `"play_state"`, `"buildable"`, `"columns"`. Column order is preserved as declared.
- **Column keys:** every column writes all eight keys in order: `"name"`, `"type"`, `"optional"`, `"unique"`, `"default"`, `"index"`, `"case_insensitive"`, `"on_delete"`.
- **Defaults:**
  - Time defaults (`"current_timestamp"`, `"current_date"`, `"current_time"`) are written as those literal strings, never resolved against the clock.
  - Nested object keys inside `"default"` are sorted in ascending UTF-8 byte order.
  - Strings escape `"`, `\`, `\b`, `\f`, `\n`, `\r`, `\t`, and control characters `U+0000..U+001F` as lowercase `\u00xx`; other UTF-8 characters (including `/`) are written unescaped.
  - Numbers follow ECMAScript `Number::toString` / RFC 8785 (JCS) formatting: `-0` / `-0.0` writes `0`, whole-number floats such as `2.0` write `2`, and all other finite numbers use shortest round-trip decimal notation.

### Exporting and parsing

- **Exporting** (`exportCatalogue(definitions)` in TypeScript, `OdgnEcs.Catalogue.export/1` / `export!/1` in Elixir) validates every Component Definition as [Component Definitions](#component-definitions) does (`invalid_component` or `reserved_column`), refuses duplicate component names (`invalid_component`), and validates every non-null `default` against its column type and safe-integer range (`invalid_value`, keeping time defaults literal on text/time columns). Checking defaults up front is intentionally stricter than an initial `define` (which checks a default only when a write applies it or a redefinition adds or fills a column), so broken defaults fail at catalogue export rather than slipping into authoring tools.
- **Parsing** (`parseCatalogue(json)` in TypeScript, `OdgnEcs.Catalogue.parse/1` / `parse!/1` in Elixir) reads a catalogue JSON string into `{version, components}` (preserving the file's component order).
  - Malformed JSON, duplicate keys in any JSON object, non-finite/overflowing numbers (such as `1e400`), unpaired UTF-16 surrogates (such as `"\ud800"`), a non-object root, a missing or non-positive-whole-number `version` (or one outside the safe integer range), or a missing or non-array `components` field fails with `invalid_format`.
  - A whole-number `version` (such as `1`, `1.0`, or `1e0`) is accepted as an integer; any whole-number `version` greater than `1` (such as `2` or `2.0`) fails with `newer_format`.
  - Omitted optional fields take their defaults (`play_state: false`, `buildable: false`, `optional: true`, `unique: false`, `default: null`, `index: false`, `case_insensitive: false`, `on_delete: "restrict"`).
  - Invalid component or column shapes, non-boolean flags, duplicate component names, unknown types, or invalid defaults fail with `invalid_component`, `reserved_column`, or `invalid_value` as in export. Whole-number float defaults on `int` or `eid` columns normalise to integers.

## Writing and reading components

- **A write replaces the whole component.** A property the data leaves out takes its default, or null. Writing a component an entity already has, with the same data, is no change.
- **Defaults** are applied when a write leaves a property out. An explicit null is kept, and is refused if the property is required. The time defaults `current_timestamp`, `current_date` and `current_time` are resolved when the component is written, as UTC ISO-8601 text.
- **A required property** with no value and no default is `missing_value`. So is an explicit null.
- **Integer range and whole-number floats:** checked on write before reaching any backend per [Types](#types) (`invalid_value`); see [`storage.md`](storage.md#units-and-ranges) for reading legacy SQLite files.
- **A property the definition doesn't have** is `unknown_property`.
- **A component that isn't defined** is `unknown_component`.
- **Writing to an entity that doesn't exist** is `unknown_entity`.
- **A unique clash** with another entity is `constraint`. An entity may write its own value again.
- **Writing many** components of one kind at once is atomic. If any row fails, none is written.
- **Removing** a component the entity doesn't have changes nothing.
- **Reading** a component the entity doesn't have gives null.

A write that fails changes nothing.

## References

A Reference is an `eid` property. Writing one that refers to an entity that doesn't exist is `constraint`.

When an entity is deleted, each Reference to it acts as its `on_delete` says:

- **`restrict`** refuses the delete as `referenced`.
- **`nullify`** sets the property to null. The holder keeps the component.
- **`cascade`** deletes the holder: the whole entity, with all its components, which in turn applies the Reference actions of everything that refers to the holder.

A delete is atomic. If a `restrict` anywhere in the chain of cascades refuses it, nothing is deleted or nullified. Deleting the holder of a Reference never affects the entity it refers to.

## Queries

A query lists entity ids. Its options all have to hold:

- **`with`**: the entity has every named component. A component that isn't defined matches nothing.
- **`where`**: conditions on properties. A condition implies `with` for its component, and a condition on a component that isn't defined matches nothing.
  - `[component, property, value]` and the `==` operator test equality, where null equals a null property.
  - `!=` with a value also matches a null property, as long as the entity has the component. `!=` with null matches every property that isn't null.
  - `<`, `<=`, `>` and `>=` compare numbers numerically, strings by their code points, and booleans with `false` before `true`. They never match null, a list or an object, on either side.
  - `in` takes a list and matches any of its values. It never matches a null property, even when the list holds null. An empty list matches nothing.
  - A `case_insensitive` property compares ignoring ASCII case. On a `json` property that covers a string it holds directly, not one nested in a list or an object.
  - **Values of different kinds never match.** The kinds are number, boolean, string, list and object, and nothing is converted between them: `1`, `true` and `"1"` are three different values. A condition whose value is of another kind than the property's isn't malformed. `==`, `<`, `<=`, `>` and `>=` match nothing, `!=` matches every entity with the component, and `in` skips that value and still tests the others. All numbers are one kind, so an `int` or `eid` property can be compared with `2.0` or `1.5`.
  - A `json` property compares by the kind of the value each entity holds. Lists and objects, in `json` and `array` properties, are equal when their contents are, whatever the order of an object's keys, and nested values of different kinds are unequal.
- **`eids`**: only these entities.
- **`order_by`**: a list of `[component, property]`, each ascending unless `desc` is given. It doesn't filter: a null property, or a missing component, sorts first in ascending order and last in descending order.
- **`limit`**: at most this many.

Without `order_by` the results come in ascending id order. With `order_by`, ties are broken by ascending id.

**Select** runs the same query and returns, for each entity, the data of each named component it has. A named component that isn't defined is left out. The conditions and the data come from one consistent read, even while another connection writes to the World.

Queries and `select` also run inside open transactions and savepoints (where [read-only inspection](#read-only-inspection) returns `busy`), observing uncommitted creates, writes, removals, deletions, Reference actions, redefinitions and rollbacks.

A malformed query is the caller's mistake, not a Store error. That covers an unknown property, an unknown operator, or `in` without a list. Each language raises its argument error: `TypeError` in TypeScript, `ArgumentError` in Elixir.

## Read-only inspection

[ADR 0010](../docs/adr/0010-keep-inspection-independent-of-gameplay.md) separates inspection of current state from recording history. The Host serialises inspection with gameplay through the active Writer. Check for `busy` before checking Writer authority or validating the query and page. When the World is idle, Mnesia checks Writer authority and propagates authority errors before validating arguments.

- A read during an open Store transaction or savepoint, a Step (including its completion hook), a System callback, a TypeScript Frame or an adapter Pump returns `busy`. A direct System callback ends on return or throw. The engine continues to guard the Step while awaiting an asynchronous result.
- Each successful read returns detached data. Inspection leaves the Store's Change set, pending writes, schedules, clocks and persistent schema unchanged. It never flushes writes or loads tracked Components into an Entity cache.
- List Component Definitions in ascending name order. Query matching Entity identities in [query order](#queries). All inspection lists accept a non-negative offset and limit, defaulting to 0 and 100. Their sum must be at most 9,007,199,254,740,991. A malformed page raises the language's argument error. Each page reads current state, so concurrent changes between requests can move results.
- Each identity pairs an Entity ID with an opaque lifetime identifier. It stays equal for the same live Entity in the same open Store. An explicit replacement gets a new identifier even when its ID is unchanged. Rolling back a deletion restores the original identifier. Rolling back only an insertion after a committed deletion leaves the ID absent. Revalidate identity after reopening.
- Reading an Entity by ID returns its identity, Components by name, live Definition name (or null) and Lineage (or an empty list). A missing Entity gives null. A live Entity with no Components gives an empty Component map.

Elixir inspection requires the opener's ETS tables for tracking execution and Entity lifetimes. If the opener exits and those tables are lost, inspection returns `{:error, :unavailable}` even if the storage backend remains usable. A terminated executor no longer counts as running. Any transaction it left open still makes the World busy.

TypeScript World reads include pending Component additions, edits and removals in query selection and Entity data. The Entity read also gives the stored value for each pending Component, or null for an addition. A pending Entity deletion hides the Entity. Pending writes alone never make the World busy. Reading the Store directly gives its stored view.

### Inspecting References

Follow [References](#references) one hop at a time. An outgoing read takes the holder's Entity ID. An incoming read takes the target's Entity ID. An invalid direction or a supplied ID outside the positive safe integers raises the language's argument error.

Return one entry per non-null `eid` property, including self-references and distinct properties pointing to the same target. Ignore ordinary numbers and IDs inside JSON or arrays. Each entry gives the holder and target identities, Component Definition name, property name and declared `on_delete` action. Sort by Component name, then property name, then holder ID, all ascending. Apply the page to this combined order. A read with no matches returns an empty list.

TypeScript always includes `componentPending` and `targetPendingDeletion`. Both flags are false on Store reads. Elixir has no pending Component view and omits both flags.

A TypeScript World read uses pending Component values in both directions. Omit holders marked for deletion and removed Components. Mark a Reference whose Component has a pending write, even when another property changed. A pending value can name a positive safe ID that has no live Entity. Show that ID with a null lifetime. Skip malformed pending values.

When a target is marked for deletion, keep its identity and flag the pending deletion in both directions. Incoming reads can still find its holders by ID. Never predict a deletion's effect. A failed flush leaves the pending view intact. A successful flush exposes the resulting References. Reading the Store directly always uses stored rows.

### Inspecting the Change set

Read a page of the [Change set](#change-sets) the Host would take now. Resolve net changes before applying offset and limit, in Entity ID then Component name order. Reading any number of pages leaves the next take or discard unchanged. A TypeScript World read uses stored rows here. Pending edits enter the Change set on flush.

Include the Entity ID, lifetime, Component name, kind and resulting data. For an addition or change, use the lifetime of the Entity holding the resulting Component. For a removal, use the lifetime at the start of the Change set, even if an import has since reused the ID. Taking or discarding the Change set resets this baseline. Rolling back a take or discard restores it.

### Recording committed Component changes

Attach a recorder to the open Store through its Writer. The same busy and authority checks as for inspection apply before option validation. Each Recording starts empty at attachment. It observes subsequent Store writes independently of other recorders and the Host's Change set. Taking or discarding that set has no effect on recording. Pending TypeScript edits enter a Recording only on successful flush and commit.

Use the [Change set rules](#change-sets) with a fresh baseline for each standalone atomic write or successful outer commit. Releasing the outermost savepoint commits. Inner releases remain tentative, and rolling back a savepoint discards its changes. Failed writes and rolled-back work contribute nothing. A commit with no open transaction is refused and leaves the recorder unchanged. Never publish Component changes on an unconfirmed commit or release. If the transaction remains open its notes remain tentative until the Host commits or rolls back. If the backend has ended the transaction, discard all tentative notes, including those of enclosing savepoints.

Within each Recording, number records by increasing `sequence` and non-empty commits by increasing `commit`, both starting at 1. Order a commit's changes by Entity ID then Component name. Each `change` record has the same identity, Component, kind and resulting data as an inspected change. With `previous` enabled, include the original lifetime and data, or null for an addition. When a commit replaces an Entity under the same ID, a changed Component identifies the replacement and its previous value identifies the original.

- Default to 1,000 records, 1,048,576 bytes of retained payload and `previous` off. Count the UTF-8 bytes of the implementation's compact JSON encoding of each retained Component data object, including previous data. Different encodings of the same number can affect the byte count and eviction boundary (see [S3](discrepancies.md#storage-and-values)). Null for an absent Component and record metadata cost no payload bytes.
- Keep each value whole. Prefer the resulting data if both values together exceed the byte limit. Keep a summary for an oversized value, omit its data field and list `data` or `previous` in `omitted`. Preserve the lifetime even for omitted values. Zero bytes keeps only summaries. While a transaction is open, track each touched Entity and Component pair and stage at most another payload budget of previous data in first-touch order. For a single Entity deletion, visit the affected pairs in Entity ID then Component name order. Mark previous data that could not be staged as omitted.
- Evict oldest records first until both limits hold. A commit can span pages or lose its earliest records. A read returns detached `records` strictly after a sequence number (default 0), up to a limit (default 100). It also reports the highest sequence issued (`latest`, initially 0), cumulative record count evicted (`evicted`) and retained payload `bytes`. A cursor below `evicted` indicates a gap. Reading consumes nothing.
- Counts, byte limits and cursors must be non-negative safe integers. The record capacity must be positive and `previous` must be boolean. Invalid values raise the language's argument error.

A Recording starts `active`. Detach immediately on request, before closing the backend (even if close fails), or on successful Restore or Fork into that Store. Ignore replacement writes and leave recorders active on a failed replacement. Recordings stay outside snapshots. An internal recording fault stops only that recorder with status `failed` and error `capture_failed`. Keep a short runtime-specific error kind on the failed Recording. Exclude exception objects, messages and stacks so diagnostics cannot retain arbitrary payloads or run Host formatting code. Preserve the Host's result or exception. Both detached and failed Recordings retain their available history for reading. In Elixir, the process attaching the recorder owns its history until it disposes of it or exits.

### Recording System execution

Set the boolean `systems` option to true to include executions in the same bounded sequence as Component changes. It defaults to false. Arming, checking when a System is due and selecting its inputs do not count as executions. Append records as events happen. Never rewrite an earlier record to add an outcome.

- Append a `system` record on entry to the callback. Its `sequence` identifies the execution within this Recording, even for nested calls. Include the System name, time (`at`), time source, whether a transaction or savepoint was open (`transactional`) and the number of matched Entities (`matched`). Use `caller` and the supplied time for direct Systems, `engine` and World milliseconds for scheduled Systems, and `frame` and Frame milliseconds for TypeScript Frame Systems. Frame Systems have no Store query, so their count is null.
- Include the enclosing Step or Frame in `context` as `{type, at, attempt}`, or null outside one. Use the enclosing clock for this `at`, even for a direct call with its own time. Assign an increasing attempt number within the Recording on entering a Step or Frame. All Systems in the same attempt share it. A retry gets a new attempt even at the same time.
- Append an `outcome` with the entry sequence in `execution`, elapsed wall time in milliseconds from a monotonic clock, and `returned` or `threw`. Keep neither the result nor the exception. In TypeScript a direct or Frame callback ends at synchronous return or throw. Pass direct results through unchanged. Mark a native Promise with `promise: true` only where a safe brand check is available. Never read `then` or subscribe to a direct result. The TypeScript engine already awaits a scheduled callback. Measure through that await and report `fulfilled` or `rejected`, or `threw` for a synchronous throw.
- Only executions that began inside a transaction or savepoint receive a `transaction` record. Link it by `execution`. Resolve in entry order, with `rolled_back` for the affected scope on rollback, or `committed` after publishing any changes on outer commit. An inner release transfers unresolved links to the parent. A failed inner release that leaves the transaction open resolves nothing. An unconfirmed commit, including an outermost release, reports `unknown`. Keep links for a later retry or rollback only if the transaction remains open. Each retry or rollback appends another `transaction` record for the same `execution`. Use the highest `sequence` for its latest known outcome. An error ending the whole transaction without confirmation affects all outstanding links.
- Include the same `commit` as the published changes, or null when there are none or the outcome is unconfirmed. Several Systems can share one commit. Do not attribute a specific write to one of them. Standalone writes remain committed even if a direct callback subsequently throws.

By default omit matched identities. A positive `maxMatchedIds` (Elixir `max_matched_ids`) requires `systems` and requests up to that many `{id, lifetime}` pairs in input order, captured on entry. The limit defaults to zero and must be a non-negative safe integer. Count the compact UTF-8 JSON bytes of the System name and the entire retained `matches` array against the same payload limit as Component data. Keep the name whole or omit it if it exceeds the budget. Then keep the longest prefix of `matches` that fits in the remaining bytes. List `name` in `omitted` if unavailable or too large, and `matches` if the requested array is missing or truncated by either limit. Never invoke a Frame name accessor for inspection.

Keep at most the record capacity in unresolved transaction links, dropping the oldest first. A link needs only the execution sequence and its scope. A later outcome can refer to an evicted entry but never restores it. Detach or failure drops all outstanding links immediately.

### Inspecting clocks and System schedules

Read stored engine World time in milliseconds, defaulting to zero. TypeScript also returns the separate stored Frame time in milliseconds, including fractional values. The engine can hold a different time in memory after a failed Step.

For [Store Systems](#systems), the Host supplies names and intervals in scheduling order and identifies their time source. Use `engine` for engine World milliseconds and `caller` for direct Systems in caller-defined units. Reject other sources with the language's argument error. The Store persists only names and times. It cannot infer the source or interval. TypeScript Frame Systems keep their schedules in the loop.

Return a page in the supplied order. Include the name, interval, source, recorded time and next due time (recorded time plus interval). Arming alone records a time. An unseen System has two null times and remains unarmed. In SQLite an absent `ecs_systems` table means all Systems are unseen. These reads must work with query-only mode enabled on fresh and populated Worlds.

## Transactions

Changes to World state take part in transactions, including Entities, Components, definitions and System schedules. The open Store’s Entity ID counter survives rollback. A transaction is opened by `begin` and ended by `commit` or `rollback`.

**Savepoints** nest within a transaction or within one another. Each is named, and names are case-sensitive. When open savepoints share a name, it means the innermost. A savepoint opened outside a transaction starts one, which ends when the savepoint does.

- **`savepoint(name)`** opens one.
- **`release(name)`** ends it, and any savepoints still open inside it, and keeps its work in whatever encloses it.
- **`rollback_to(name)`** undoes everything since it opened, including savepoints opened within it, released or not, and ends it.

`commit` and `rollback` also end every savepoint still open in the transaction, and the transaction itself when a savepoint started it.

**Misuse** is `invalid_transaction`. The Store refuses it before calling the backend, and leaves the World, the Change set, Recordings and any open transaction as they were:

- `begin` while a transaction or savepoint is open. Nest with a savepoint instead;
- `commit` or `rollback` with nothing open;
- `release` or `rollback_to` with a name that isn't an open savepoint.

A transfer that meets an open transaction reports [`uncommitted_transaction`](#moving-a-world-between-backends) instead.

A released savepoint's work is still undone if anything enclosing it rolls back. After `rollback` or `rollback_to`, the Store's definitions match the World's as they were before the transaction or savepoint. Once a savepoint ends, its name can be used again.

The Store never begins or ends a transaction of its own accord, apart from making a single operation atomic (a redefinition, a write of many, a delete). An operation that fails leaves the work before it in the transaction as it was.

## Change sets

A Change set lists the components added, changed and removed since the last Change set was taken. Taking it starts the next one. It belongs to the open World, not to its saved state: a World that has just been opened has an empty Change set.

Each entry is `[eid, component, kind, data]`, in order of entity id, then component name. `data` is the component's data now, or null when it was removed. The set is net:

- **`added`**: the entity didn't have the component when the set began, and has it now.
- **`removed`**: the entity had it when the set began, and doesn't now.
- **`changed`**: the entity had it when the set began and has it now, and a write altered it in between, or it was removed and added again. A later write that restores the data doesn't take the entry away.
- A component added and then removed within the set isn't listed.

A write compares values as the property does: a `case_insensitive` property rewritten with only its case changed is no change.

Work that is rolled back is not in the Change set. Taking the Change set inside a transaction or savepoint is undone along with it, so after the rollback the set holds what it held when the transaction or savepoint opened. Removals caused by deleting an entity, or by a `cascade`, are listed, and so are the properties a `nullify` empties.

## Query subscriptions

A [Query subscription](../GLOSSARY.md#the-store) maintains an independent committed view over a fixed query and optional projected Components, allowing a Host to pull coalesced [Query deltas](../GLOSSARY.md#the-store) without rebuilding the full view or touching the Store's [Change set](#change-sets) ([ADR 0018](../docs/adr/0018-maintain-query-subscriptions-in-the-store-with-pull-deltas.md)). Subscriptions live in the shared Store layer above the backend contract ([ADR 0005](../docs/adr/0005-the-store-backend-contract-is-synchronous-and-checks-before-the-backend.md)), stay outside snapshots and saved World files, and work identically across memory, SQLite and Elixir Mnesia.

### Creating a subscription

- **Ready checks:** `subscribe` (`subscribeQuery` in TypeScript, `OdgnEcs.subscribe/2` in Elixir), `pull` and `resync` on a live subscription check for `busy` first (open Store transaction or savepoint, active Step, System callback, TypeScript Frame or adapter Pump), then check Mnesia Writer authority in Elixir, and only then validate options. Detached (`disposed` or `failed`) handles report their terminal status immediately without checking `busy` or accessing the Store. In Elixir, losing the opener's ETS tables makes live operations return `{:error, :unavailable}` rather than guessing an Entity lifetime.
- **Query and pagination options:** accepts the shared [query options](#queries) (`with`, `where`, `eids`, `order_by`, `limit`) plus `offset` (non-negative safe integer, defaulting to `0`), optional `select` (projected Component names, defaulting to empty), and retention options (`maxChanges` / `max_changes`, positive safe integer defaulting to `1,000`; `maxBytes` / `max_bytes`, non-negative safe integer defaulting to `1,048,576`). `limit` defaults to unbounded when omitted; explicit `null` / `nil` for `limit`, `offset`, `maxChanges` / `max_changes`, `maxBytes` / `max_bytes`, or `select` is refused. When `limit` is supplied, `offset + limit` must be at most `9,007,199,254,740,991`. Subscriptions snapshot all supplied query arrays and nested condition operands at creation so later caller mutations do not alter the subscription. `order_by` properties must have an ordered scalar type (`json` and `array` properties are refused because backends do not share a cross-type JSON sort order). Malformed options or query clauses raise the language's argument error (`TypeError` in TypeScript, `ArgumentError` in Elixir), matching [Queries](#queries) identically.
- **Initial result:** returns detached `items` in query order (`order_by` with ascending Entity ID tie-breaks, sliced by `offset` and `limit`). Each item is `{id, lifetime, components}`, where `lifetime` is the open Store's opaque [Entity lifetime](#read-only-inspection) identifier and `components` holds only the present `select` Components (or `{}` when none are selected or present). TypeScript accepts a `Store` or `World`, always reading committed Store state only (pending writes and failed flushes never publish).

### Committed publication, coalescing and delta shape

Subscriptions observe only committed effects: standalone atomic Store writes, outer `commit`s and outermost savepoint `release`s. Rolled-back transactions and savepoints, refused writes or deletions, failed TypeScript `flush()` calls and pending TypeScript writes contribute nothing. Taking or discarding the Store's Change set has no effect on any subscription, and multiple subscriptions pull at independent rates.

Each `pull` returns one detached **Query delta** coalesced against that subscription's last-pulled window baseline and advances the baseline to the latest committed state. When nothing changed (or all changes cancelled out), `pull` returns four empty lists.

A delta has four orthogonal lists:

- **`left`** (ascending `id`): `{id, lifetime}` identities that left the result window, including old lifetimes of Entities replaced under the same numeric ID.
- **`entered`** (ascending final `index`): `{id, lifetime, index, components}` for Entities entering the result window, carrying all of their present `select` Components.
- **`moved`** (ascending final `index`): `{id, lifetime, index}` for staying Entities (same `id` and `lifetime`) whose sort-key values changed since the last pull and that form an ordering inversion against either a surviving unmoved neighbor in the window or another sort-key-changed Entity. Changing a sort key without crossing any surviving Entity emits no `moved` entry.
- **`updated`** (ascending `id`): `{id, lifetime, components}` for staying Entities whose projected Components changed since the last pull, carrying only the projected Components that were added, changed or removed (`null` for a removed optional selected Component). Unselected Component changes that do not alter membership or sort order emit nothing.

Coalescing compares current committed window state against the last-pulled baseline by `(id, lifetime)`:

- Entering and leaving before a pull cancels out.
- Leaving and re-entering under the same Entity lifetime cancels out if position and projected data match, otherwise reports only the net `moved` and/or `updated` delta.
- A projected Component rewritten with the same value or changing `A → B → A` (under Store value equality, including `case_insensitive` text and JSON key-order equivalence) emits no update.
- Deleting an Entity and explicitly importing a replacement under the same numeric Entity ID produces a distinct Entity lifetime and is never coalesced into an update or no-op: the previous lifetime appears in `left` and the replacement appears in `entered`, even when position and projected Components are identical.

Applying a delta to a client's ordered list deterministically reproduces a fresh query under Store value equality (including sort ties and `offset`/`limit` windows; a `case_insensitive` string rewritten with different ASCII case or a JSON object rewritten with different key order emits no update, so the client retains its previous spelling):

1. Remove every identity listed in `left` or `moved`.
2. Insert every entry from `entered` and `moved` in ascending order of its 0-based final `index`.
3. Apply each `updated` entry's `components` map (setting non-null entries and deleting `null` entries).

### Bounded retention, resynchronisation, replacement and disposal

Subscriptions never silently drop changes or omit projected fields:

- **Retention budget:** `maxChanges` bounds the number of distinct Entity IDs currently represented in the unpulled delta (`left ∪ entered ∪ moved ∪ updated`; coalesced updates to the same Entity reuse its slot, cancelled changes free their slot, and changes outside an `offset`/`limit` window consume zero slots). `maxBytes` bounds the sum of UTF-8 byte lengths of the implementation's compact JSON encoding of each non-null projected Component data map buffered in `entered` and `updated` (`null` removals and metadata cost `0` bytes; see [S3](discrepancies.md#storage-and-values)). Exceeding either limit discards buffered state and transitions the subscription to `resync_required` with reason `overflow`.
- **World replacement:** a successful `Restore` or `Fork` into the Store transitions active subscriptions to `resync_required` with reason `world_replaced`. A failed replacement leaves them active and untouched.
- **Schema changes:** committing a `define` that adds a previously undefined Component or compatibly alters a Component referenced by the subscription (`with`, `where`, `order_by` or `select`) transitions it to `resync_required` with reason `schema_changed`. Identical no-op `define` calls, rolled-back definitions and definitions of unreferenced Components have no effect.
- **Unconfirmed commits:** if a commit or outermost savepoint release fails and the backend ends the transaction without confirmation, active subscriptions transition to `resync_required` with reason `unconfirmed_commit`. If the transaction remains open for retry or rollback, tentative changes remain staged.
- **Resynchronisation:** once in `resync_required`, a subscription stops tracking commits and preserves its first `reason` (still transitioning to `disposed` if the Store closes). Calling `pull` returns `resync_required` with that `reason` without running a full query. Calling `resync` (valid on both `resync_required` and `active` handles) re-validates the query, re-runs it, resets the baseline and returns fresh detached `items`. If a newly defined Component makes the original query malformed, `resync` raises the language's argument error and leaves the subscription in `resync_required`.
- **Disposal and fault isolation:** `dispose` is idempotent, detaches immediately and frees retained state (in Elixir, exiting the subscribing process frees its ETS table automatically). Closing the Store transitions all attached subscriptions to `disposed`. An internal subscription fault isolates only that handle into a terminal `failed` state with a short runtime-specific `errorKind` (no exception objects or messages) without affecting gameplay commits or sibling subscriptions.

## Systems

The Store keeps each System’s latest arming or run time in the caller’s units. Those records take part in transactions like any other state.

- **Arming** a System at `now` records it as having run at `now`, unless the World already has a record for it. So it first runs one interval later.
- **Due**: the Systems among those given whose last run plus their interval is at or before `now`, in the order given. Asking arms any System not seen before.
- **Next due**: the earliest last run plus interval among the given Systems that have a record, or none.
- **Running** a System runs its query, records `now` as its last run, and passes the results, with any selected data, to the System. A System that has missed several intervals runs once.

## EDL history

The Store keeps the EDL history a Build or Migration records: atom and entity Lineage, Script owners, deleted Definition names, saved EDL values and the EDL hash. Live Definition names stay in the ordinary `edl_definition` component. Every EDL record takes part in transactions and savepoints like any other state, and values cross the backend contract as structured ECS values (lists and maps), leaving file encoding to the backend.

- **Deleted Definition names:** deleting an entity that holds `edl_definition` (directly or through a `cascade` Reference) records its `(name, eid)` as a deleted Definition name. Deleted Definition names stay separate from live ones and persist even if a later entity reuses the deleted entity's id.
- **Deleted entities and ID reuse:** deleted entities are excluded from live Lineage, Script owner and saved EDL value lookups. A newly allocated entity starts with no Lineage, Script ownership or saved EDL values, even when it reuses a previously deleted entity's id.
- **Script owner order:** listing Script owners returns current atoms first in EDL declaration order, then current EDL entities in declaration order, then surviving unmentioned entity owners in their previous relative order, excluding deleted entities.

## Engine state

The Store keeps the engine's persistent state: World time (in milliseconds), scheduled timers and Waiting inputs. Every engine record takes part in transactions and savepoints like any other state.

- **World time:** defaults to `0` in an empty World and updates atomically inside the active transaction or savepoint. World time must be an integer from `0` to `8,060,514,454,740` ms inclusive (the last whole millisecond whose timer instant stays within ±(2<sup>53</sup> − 1) microseconds since the Unix epoch; [ADR 0014](../docs/adr/0014-keep-shared-integers-within-the-safe-range.md)). Any other value — including negatives, fractions, `NaN`, or values above the bound — is refused before anything is written with the language's argument error (`TypeError` in TypeScript, `ArgumentError` in Elixir). The TypeScript Frame time in `ecs_meta` is a separate clock and stays fractional.
- **Timers:** each timer belongs to an existing `owner` entity and is identified by a backend-assigned integer `id`, plus `(owner, script, name)`, fire instant `at` (microseconds since the Unix epoch), `message` and JSON `args` text.
  - A timer's `at` must be an integer from −9,007,199,254,740,991 to 9,007,199,254,740,000 µs inclusive (within ±(2<sup>53</sup> − 1) and not past `8,060,514,454,740` ms of World time). Any other value is refused before anything is written with the language's argument error.
  - Scheduling a timer replaces any existing timer with the same `(owner, script, name)` atomically and assigns a strictly increasing `id` within the open backend (so a cancelled or replaced timer's `id` is not reused during the same session).
  - Deleting an entity removes every timer whose `owner` is that entity.
  - Listing due timers (`at <= cutoff`) returns them ordered by `(at, id)` ascending. Listing all timers, or timers for a `script` or `owner`, returns them ordered by `id` ascending.
  - Querying the next timer instant returns the smallest `at` across all timers, or none.
- **Waiting inputs:** inserting records `(actor, input)` and returns its row id; deleting removes a row by id; taking returns all remaining rows in insertion order and clears them.
- **Step receipts:** keyed by a World-scoped, non-empty valid UTF-8 Idempotency key, storing the Step's committed `world_time` and an optional JSON-compatible Host result (distinguishing an omitted result from a stored JSON `null`). Listing orders receipts by `key` ascending; pruning deletes receipts matching optional `keys` and/or `world_time < beforeWorldTime` and returns the count removed.

## Host collections

A World provides named, transactional collections of Host data records (such as Step outboxes, indexes, or session records) that must commit and roll back with ECS state without reaching into SQLite directly ([ADR 0004](../docs/adr/0004-separate-worlds-from-storage-backends.md)).

- **Collection declarations:** each collection is declared with an identifier name (`^[a-z][a-z0-9_]*$`) and one fixed key type: `string` or `int`. Declaring an existing collection with the same key type is idempotent; declaring it with the other key type fails with `incompatible_change`. Operating on an undeclared collection fails with `unknown_collection`.
- **Key types and ordering:**
  - `string` keys are valid UTF-8 strings (no lone surrogates or invalid byte sequences), ordered by UTF-8 bytes (equivalent to Unicode code-point order).
  - `int` keys are safe integers in the closed range `-(2^53 - 1)..(2^53 - 1)` (`-9007199254740991..9007199254740991`), ordered numerically.
  - Mismatched key types, invalid UTF-8 strings, floats, and out-of-range integers fail with `invalid_value`.
- **Values:** any JSON-compatible value (including `null`, booleans, finite numbers, valid UTF-8 strings, arrays, and valid UTF-8 string-keyed objects/maps). Non-JSON or invalid UTF-8 values fail with `invalid_value`.
- **Missing vs stored `null`:** reading a missing key is distinct from reading a key whose stored value is JSON `null` (`undefined` vs `null` in TypeScript; `:not_found` vs `{:ok, nil}` in Elixir).
- **Operations:** `defineCollection` / `define_collection`, `hostCollections` / `host_collections`, `hostGet` / `host_get`, `hostPut` / `host_put`, `hostDelete` / `host_delete`, `hostScan` / `host_scan` (inclusive `from` and `to` bounds, non-negative integer `limit`, `order`: ascending or descending), and `hostCount` / `host_count`.
- **Transactions and persistence:** collection declarations and items participate in transactions and nested savepoints alongside ECS state, and persist across World reopen and cross-language interchange.

## Moving a World between backends

A World moves between backends (such as SQLite to memory, memory to SQLite, or between two instances of the same backend) by capturing a committed boundary snapshot and loading it into an **Empty World** via **Restore** or **Fork** ([ADR 0004](../docs/adr/0004-separate-worlds-from-storage-backends.md#moving-a-world-between-backends)):

- **Committed boundary:** capturing a snapshot (`snapshotWorld` in TypeScript, `OdgnEcs.snapshot/2` in Elixir) refuses to read from an open transaction (`uncommitted_transaction`) and reads the entire World inside a consistent read transaction so concurrent writers cannot interleave. Live Runs, uncommitted `World` writes, and Change sets are excluded, and capturing a snapshot never mutates the source (including its persistent schema, Change set and Waiting inputs). In SQLite, an absent `ecs_systems` table means the System schedule is empty.
- **Custom SQL tables:** when snapshotting a SQLite World that contains tables outside the standard format 2 schema, every such table must have an explicit Host mapping to Host collections, or an explicit `'ignore'` / `:ignore` opt-out (recorded on the snapshot's `ignoredCustomTables` / `ignored_custom_tables`, and reported again by Restore). Only entries the Host supplies explicitly count, whatever the table's name: in TypeScript an inherited property such as `constructor` is not a mapping, and Host collection names given by a mapping are matched the same way. Every table is checked before any mapping runs. Any unmapped custom table or key collision during mapping refuses the snapshot with `lossy_transfer` without damaging the source.
- **Empty destination:** loading a snapshot into a destination with an open transaction fails with `uncommitted_transaction`, and loading into a non-empty destination fails with `lossy_transfer` without modifying the destination. A destination is empty when its current committed state matches a newly created World apart from the World ID. Previous use is allowed.
  - Any Entity, Component Definition, EDL history (including a hash or deleted Definition name alone), System schedule, Host collection declaration, timer, Waiting input or Step receipt counts as state. So does non-zero World time or Frame time. A custom SQL table counts even without rows. Unrecognised metadata also prevents transfer.
  - Standard storage tables alone, explicitly stored zero clocks, temporary Change sets and session allocation counters do not count. Both SQLite implementations recognise the standard TypeScript `ecs_meta` entry for zero Frame time on the destination. Source mapping rules are unchanged.
  - Each backend reports the categories present through `presentState` / `present_state` without copying a World or creating tables. The Store checks these facts before any Host transformation and again inside the load transaction before writing the World ID.
  - Each requested Fork transformation runs once outside that transaction. Independent Host effects survive a refused transfer. If a callback creates an Entity in the destination, Fork returns `lossy_transfer` and leaves that Entity and the original World ID intact. If the Host leaves a transaction open, transfer refuses it with `uncommitted_transaction` and leaves the transaction to the Host.
  - Restore and Fork preserve each transferred Entity ID. Subsequent automatic creation uses one more than the greater of the destination’s previous counter and the largest transferred Entity ID. The source’s allocation counter does not transfer.
  - Restore and Fork preserve each transferred timer ID. Subsequent timer allocation must exceed both the greatest transferred ID and every timer ID previously allocated in the open destination.
- **Restore** (`restoreWorld` / `OdgnEcs.restore/3`):
  - Requires a fresh positive integer Writer generation (`writerGeneration` / `:writer_generation`); missing or invalid generations fail with `authority_required`. On memory and SQLite, this gates Restore so the Host explicitly establishes fresh authority after retiring any prior Writer; backends that persist Writer generations (such as Elixir's `OdgnEcs.Mnesia`, [ADR 0007](../docs/adr/0007-mnesia-stages-in-memory-and-persists-dirty-records.md), and replicated backends) also persist the generation on Restore, reject stale generations with `authority_required`, and check it atomically on every commit.
  - Preserves the World ID, entity IDs (including sparse IDs), component definitions and rows, References, EDL history, World time, System schedules, timers (with IDs and encoded arguments), Host collections, Step receipts in the saved state, and Waiting inputs (preserved in the destination so the engine's restart path reports them as abandoned once).
  - Validates snapshot engine records before writing to the destination backend and discards Change sets so the restored World starts with a clean Change set.
- **Fork** (`forkWorld` / `OdgnEcs.fork/3`):
  - Always generates a fresh World ID distinct from the source World ID.
  - Preserves entity IDs, component definitions and rows, References, EDL history, World time, System schedules, and timers.
  - Copies Host collections with optional Host transformations (such as clearing or dropping an outbox collection).
  - Clears Waiting inputs and Step receipts, starts independently of source Writer authority (the Host connects any external services explicitly), and discards Change sets.

## Errors

A failed operation reports one of these codes. Every backend reports the same code for the same failure.

| Code                      | When                                                                                                                                                                                            |
| ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `unknown_component`       | a component name that isn't defined                                                                                                                                                             |
| `unknown_collection`      | a Host collection name that isn't declared                                                                                                                                                      |
| `unknown_entity`          | an entity that doesn't exist                                                                                                                                                                    |
| `unknown_property`        | data with a property the definition doesn't have                                                                                                                                                |
| `invalid_value`           | a value of the wrong type or an exhausted Entity ID range                                                                                                                                       |
| `missing_value`           | a required property with no value and no default                                                                                                                                                |
| `invalid_component`       | a definition with a bad name, an unknown type, a property named twice, or a bad option                                                                                                          |
| `reserved_column`         | a property named `id` or `eid`                                                                                                                                                                  |
| `incompatible_change`     | a redefinition that isn't one of the compatible changes                                                                                                                                         |
| `dangling_reference`      | a stored Reference to an entity that doesn't exist, found when an older World's References are brought up to date                                                                               |
| `referenced`              | a delete refused by a `restrict` Reference                                                                                                                                                      |
| `constraint`              | a unique clash, or a Reference to an entity that doesn't exist                                                                                                                                  |
| `invalid_transaction`     | `begin` with a transaction or savepoint open, or ending a transaction or savepoint that isn't open                                                                                              |
| `newer_format`            | opening a World file or parsing a Component catalogue whose format version is newer than the library reads ([`storage.md`](storage.md#the-format), [Component catalogue](#component-catalogue)) |
| `invalid_format`          | opening a World file or parsing a Component catalogue whose format marker or envelope isn't valid ([`storage.md`](storage.md#the-format), [Component catalogue](#component-catalogue))          |
| `unavailable_backend`     | requesting a storage backend that is not installed or configured                                                                                                                                |
| `uncommitted_transaction` | capturing a World snapshot or loading one into a destination while a transaction or savepoint is open                                                                                           |
| `lossy_transfer`          | a transfer that would lose data (unmapped custom SQL table or non-empty destination)                                                                                                            |
| `authority_required`      | restoring a World without establishing fresh Writer authority                                                                                                                                   |

A backend reports any other failure under its own name, such as `sqlite`, with the cause. The corpus never asserts those codes.
