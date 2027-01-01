# @odgn/ecs API map

Where things are, and the behaviour the signatures don't show. Read the source for full types.

## Components: `src/component/`

```ts
import { defineComponent, s } from '@odgn/ecs/component';

const stats = defineComponent({
  id: 'stats',
  schema: { hp: s.int(), tags: s.array('string') }
});
```

- The schema builders are `s` in `component/builder.ts`: `int`, `float`, `number`, `string`, `boolean`, `enum`, `json`, `array`, `entityId`, `date`, `datetime`, `time`, `timestamp`, `now`, `uuid`, `email`, `pk`.
- `s.entityId()` is a Reference (an `eid` column): it must name an entity that exists. `.onDelete('restrict' | 'nullify' | 'cascade')` says what deleting that entity does; `restrict`, the default, makes the delete fail.
- Field types are what a read from the database returns: `datetime` is a `Date`; `date`, `time` and `timestamp` are strings. Write those types too: a write stays in the cache as given until the next query reloads it.
- `s.json<T>()` types the value as `T`, `unknown` without it, and `s.array('string')` types the items. Those TypeScript element types aren't checked at runtime, though the Store still checks that `array` is a list, rejects cycles and non-finite or out-of-range whole numbers (`±9,007,199,254,740,991`), and stores a plain copy of objects and arrays.
- `s.enum(['idle', 'walking'])` types the field as `'idle' | 'walking'`.
- `world.create` may leave out fields that have a `.default()`; reads still type them as present.
- Each field is a column of the same name; `id` and `eid` are reserved field names.
- A column is required unless made `.optional()` (in EDL `def` blocks, an unflagged column is optional and `not null` is required).
- `world.create`, `addComponent` / `addComponents`, `createComponent`, `applyComponentDefaults`, entity proxy assignment (`e.comp = {…}`), and component proxy mutations (`e.comp.prop = …`, `delete e.comp.prop`, `Object.defineProperty`) follow the Store's value rules: unknown properties throw `StoreError('unknown_property')`, omitted properties take their declared `.default()` or `null`, explicit `null` bypasses defaults, and required properties that are omitted with no default, or set to `null`, throw `StoreError('missing_value')`. `applyComponentDefaults` also throws `StoreError('unknown_component' | 'invalid_value')` for an unknown component or non-map input, and `createComponent` accepts `''` and `0` for required fields. `world.create` and `addComponents` check every component before allocating an entity or mutating state.
- `current_date`, `current_time`, and `current_timestamp` defaults resolve to ISO strings for `date`, `time`, and `timestamp` columns, and to a `Date` for `datetime`.
- `addComponent` / `removeComponent` (`component/add.ts`, `remove.ts`) are the function forms of assigning to an entity.
- **Component catalogues (`src/store/catalogue.ts`, re-exported from `@odgn/ecs` and `@odgn/ecs/store`):** `exportCatalogue(definitions)` takes an iterable of `CDef` (from `defineComponent`) or `Component` (from `component`) definitions and returns canonical, pretty-printed JSON (`CATALOGUE_VERSION = 1`), byte-identical to `OdgnEcs.Catalogue.export!/1` in Elixir ([rules](../../../../spec/store.md#component-catalogue)). `parseCatalogue(json)` validates and decodes a catalogue file back into `{ version, components }`. Commit the exported file (for example `components.json`) and keep it fresh in your own test suite, since EDL authoring tools never run Host code:

```ts
import { readFileSync } from 'node:fs';

import { expect, test } from 'bun:test';

import { exportCatalogue } from '@odgn/ecs';

import { HOST_COMPONENTS } from './components';

test('committed component catalogue matches Host definitions', () => {
  expect(readFileSync('components.json', 'utf8')).toBe(
    exportCatalogue(HOST_COMPONENTS)
  );
});
```

## World: `src/world/index.ts`

- `await createWorld([defs], options?)`, or `await createWorld(edlSource)`, which reads the component defs from the EDL and loads its entities. With no `path`, `backend`, or SQLite options, it opens a fresh private in-memory World (`memoryBackend`). Passing a `path` (including `':memory:'`) or SQLite options selects SQLite after `registerSqliteBackend()` from `@odgn/ecs-sqlite` (choose `DatabaseType.BUN` or `DatabaseType.WASM`).
- `world.create(components?)` returns a proxied entity.
- `world.get(id)` returns `{ id, world }` with no components loaded, or `null`, also for an entity deleted but not yet flushed.
- `world.delete(entity)` marks the entity for deletion when the world is next flushed.
- `world.query(opts)` returns one entity or `null`; `world.queryAll(opts)` returns an array; `world.queryIterator(opts)` returns a `using`-disposable iterator.
- `world.flush()` writes the pending changes and deletions in one transaction. If the flush fails, correct the pending writes and retry. Rolling back an enclosing savepoint still restores the earlier pending state, even for a Host savepoint named `ecs_flush`.
- `composeEDL(text, options?)` returns an immutable `EDLComposition` with `hash`, `path`, `definitions`, `atoms` and `entities`. A `ComposedEntity` has resolved `components`, the Entity's `own` assignments, and direct bases in `extends`. Both `componentProvenance[component]` and `provenance[component][property]` give a winning `EDLContribution` and ordered history. Source positions use `EDLLocation`. Inspect `EDLError.diagnostics` for structured `EDLDiagnostic` entries. See [Composition and Overrides](EDL.md#composition-and-overrides).
- `createWorld`, `executeEDL`, `world.executeEDL`, `migrateEDL` and `isEDLChanged` accept that composition wherever they accept EDL text.
- `world.executeEDL(source, { path })`: see `docs/EDL.md`. `migrateEDL(world, source, { dryRun, prune })` brings a built world up to date with a changed EDL (`docs/EDL.md`, Migrating a world).
- Lineage and Scripts: `getEntityLineage(eid)`, `getAtomLineage(name)` and `getScriptOwners()`.
- `saveWorld` / `loadWorld` from `@odgn/ecs-sqlite` and `world.saveToJSON` / `loadFromJSON` persist a world.
- Opening a World file marks it with the storage format, `STORAGE_FORMAT` (2), and refuses one from a newer format with a `StoreError` whose code is `newer_format`, leaving the file unchanged. `storageFormat(db)` from `@odgn/ecs-sqlite` reads a file's format without writing to it, so a Host can back the file up first ([storage](../../../../spec/storage.md#the-format)).
- Redefining a component the World file already has changes its table in place when the change is compatible (adding an optional column or one with a default, dropping one, making one optional, changing a default or index). Anything else, such as changing a column's type or adding a required column with no default, throws a `StoreError` with code `incompatible_change`.
- World time: `world.time`, moved on by `world.advanceTime(delta)`. It is kept with the World. Events fall due by it, never by the wall clock. Engine World time is a separate integer clock in `0..MAX_WORLD_TIME` ms; `@odgn/ecs/engine` exports `MAX_WORLD_TIME`, `MIN_TIMER_AT`, `MAX_TIMER_AT`, `isWorldTime` and `isTimerAt` (see [engine.md](engine.md)).

## Read-only Preflight

Import `createReloadSession` and `preflightReload` from `@odgn/ecs/reload`. Pass the live World and its last successful `composition`. Pass the verified original `buildComposition` after reopening, after a Build inside an outer transaction, or when Migration changed the source and either Composition includes anonymous Entities. Pass the optional `adapter` and verified `scriptSources` keyed by resolved path for a World with Scripts. An EDL-only Host needs no NorthTalk dependency. A custom adapter must expose a safe integer `reloadRevision` that changes with its loaded code. Otherwise Preflight returns `restart_required` with `unsupported_adapter`.

Supply `{ edl, ...readOptions }` with text or a Composition. Include `scripts` for Script replacements alone or with EDL. The Talk adapter maps each `ScriptEdit` to the loaded owners and returns a `ScriptBatch`. The plan exposes only its `scriptReview` (`ScriptReview`), including previous and candidate code identities and carried, added and removed variable names. The private preparation callback returns a `Reservation` for application to publish or abort. The adapter retains `reloadAttemptId` when the World outcome is uncertain. A `ready` result carries an immutable `plan`. Its `entities` list reports `created`, `existing`, `renamed`, `missing` and `gone`, with `from` for renames. Projected Entities include `components`, `authored` and `changes`. The plan’s `affectedScripts` lists resolved paths for replacements, edited Entities and their base Atoms. Other outcomes give `busy`, `invalid`, `restart_required` or `conflict` and a `diagnostics` array. See [the example](EDL.md#preflight).

## Applying a Reload plan

Import `applyReload` from `@odgn/ecs/reload`. Give `applyReload(session, plan)` exclusive access through the active Writer. Pass the exact ready plan. A successful call returns `{ status: 'applied', session, report }` and advances the same session. The report includes `ids` by projected Definition name, `entities` with changes and resolved IDs, `affectedScripts`, `hash` and `noop`. Even a no-op supersedes all earlier plans on this opening. The Change set remains available and held proxies for surviving Components see the committed values.

Retry `busy` after pending work settles. Obtain a new preview for `stale` or `failed`. A failed write rolls back but can spend Entity IDs. On `recovery_required`, stop and recover from committed state. Both failure outcomes include `error`. An unexpected proxy refresh exception after a confirmed commit stops play and reports that the edit committed. Reopen the World before resuming. See [EDL Reload](../../../../spec/edl.md#edl-reload).

## Storage: `src/store/`

The default memory backend (`src/store/memory/`) holds each World in JavaScript Maps and Sets. It uses an undo journal for transactions and savepoints. `await createWorld(defs, { backend: 'memory' })` selects it explicitly. Closing the World discards its state.

On every backend, only savepoints nest. Calling the Store's `begin` with a transaction or savepoint already open, or ending one that isn't open, throws `StoreError('invalid_transaction')` and changes nothing ([rules](../../../../spec/store.md#transactions)).

The Store provides `define`, `createEntity`, `put`, `putMany`, `remove`, `deleteEntity`, `get`, `query`, `select`, `takeChanges` and the transaction functions. It checks each operation before passing it to the storage backend (`src/store/backend.ts`, experimental, exported as `@odgn/ecs/experimental/store`). The World's proxies track pending changes above either backend. `flush()` writes them to the selected backend with one `putMany` per changed component.

The optional SQLite backend (`@odgn/ecs-sqlite`) uses the same World file layout as `odgn_ecs` (Hero World ADR 0019). It stores entities in `entities`, definitions as JSON in `ecs_components` and component data in one `c_<name>` table per component, with one row per entity. The EDL record lives in the `edl_*` tables, and a Definition name is the `edl_definition` component, which the World keeps out of `world.defs`.

`takeChanges(store)` returns the change set since it was last called and starts a new one. Each entry is `[eid, component, 'added' | 'changed' | 'removed', data]`. The set covers only flushed writes, includes cascades and leaves out rolled-back changes. On SQLite, temporary triggers on the connection record these changes.

## Read-only inspection

```ts
import {
  inspectDefinitions,
  inspectEntities,
  inspectEntity
} from '@odgn/ecs/inspect';

const definitions = inspectDefinitions(world, { limit: 20 });
const page = inspectEntities(world, { with: ['stats'], limit: 20, offset: 0 });
if (page.status === 'ok') {
  const first = page.value[0];
  if (first) {
    const result = inspectEntity(world, first.id);
    if (result.status === 'ok' && result.value?.lifetime === first.lifetime) {
      console.log(result.value.components, result.value.storedBeforePending);
    }
  }
}
```

Call between executions through the Writer. Each read returns `{ status: 'ok', value }` or `{ status: 'busy' }` during execution or an open transaction or savepoint. The busy check runs before query and page validation. Lists default to 100 entries starting at offset 0. Definitions sort by name. Entity queries use Store options and return `{ id, lifetime }` pairs. Compare the opaque lifetime identifier when following a selection across reads. It is local to the open Store.

An absent Entity gives an OK result with `null`. A live Entity includes its identity, `definitionName`, `lineage` and detached `components`. Pass the World for pending writes or `world.store` for stored rows. With a World, `storedBeforePending` holds the previous stored values of pending Components. An addition has a null previous value, a removal has no current value, and an Entity marked for deletion is absent. Changing returned data never updates the World.

The [optional NorthTalk adapter](../../ecs-talk/README.md#inspecting-scripts-and-active-runs) adds `talk.inspectScripts()` and `talk.inspectActiveRuns()`. To look up a Receiver, call `inspectEntity(world, receiver.id)` and check that the returned Entity's `lifetime` matches `receiver.lifetime`.

### Following References

```ts
import { inspectReferences } from '@odgn/ecs/inspect';

const incoming = inspectReferences(world, roomId, 'incoming', { limit: 20 });
if (incoming.status === 'ok') {
  for (const ref of incoming.value) {
    console.log(ref.holder, ref.component, ref.property, ref.onDelete);
  }
}
const outgoing = inspectReferences(world, occupantId, 'outgoing');
```

The exported `ReferenceDirection` type accepts `'incoming'` or `'outgoing'`. Each `InspectedReference` follows one declared `eid` property. Both `holder` and `target` carry an ID and lifetime. Results sort by Component name, property name and holder ID before pagination. Two properties pointing to the same Entity give two entries.

With a World, `componentPending` marks a pending write to the holder's Component. A pending Reference to an absent ID has `target.lifetime === null`. If the room is marked for deletion, existing References to it retain its lifetime and set `targetPendingDeletion` in both directions. You can still ask for incoming References by room ID. The deletion rule takes effect only on a successful flush. Pass `world.store` to compare stored References. Both pending flags are false on Store reads.

### Reading changes, clocks and schedules

```ts
import {
  inspectChanges,
  inspectClocks,
  inspectSchedules
} from '@odgn/ecs/inspect';

const changes = inspectChanges(world, { limit: 20 });
const clocks = inspectClocks(world);
const schedules = inspectSchedules(
  world,
  [{ name: 'pulse', every: 10 }],
  'caller'
);
```

`inspectChanges` pages through the Store's next `takeChanges` in Entity ID then Component name order without consuming anything. Pending writes appear after flush. Each `InspectedChange` has `id`, `lifetime`, `component`, `kind` and `data`. A removal has null data and retains the original lifetime across ID reuse. Additions and changes identify the Entity holding the resulting Component.

`inspectClocks` returns an `InspectedClocks` value with separate stored `engineWorldTimeMs` and `frameTimeMs` fields. The engine's in-memory time may be ahead after a failed Step. The Frame clock can be fractional.

Pass Store Systems in scheduling order, with `'engine'` for engine World milliseconds or `'caller'` for direct Systems in your own units. The Store saves only names and times. The optional fourth argument is a page. Each `InspectedSchedule` contains `name`, `every`, `timeSource`, `recordedAt` and `nextDue`. Arming sets a recorded time even before the first execution. Unseen Systems keep both times null until armed or run. Frame Systems have a separate in-memory schedule in each loop.

### Recording committed changes

A browser Host can follow a Reference without knowing the Component names. Here the Host already has pending edits to flush. The same imports work in a Worker.

```ts
import {
  inspectEntities,
  inspectEntity,
  inspectReferences,
  startRecording
} from '@odgn/ecs/inspect';

const started = startRecording(world, { maxRecords: 50, maxBytes: 65536 });
if (started.status === 'ok') {
  const history = started.value;
  try {
    const page = inspectEntities(world, { limit: 1 });
    const first = page.status === 'ok' && page.value[0];
    if (first) {
      const links = inspectReferences(world, first.id, 'outgoing');
      const link = links.status === 'ok' && links.value[0];
      if (link) console.log(inspectEntity(world, link.target.id));
    }
    world.flush();
    console.log(history.read({ after: 0, limit: 10 }));
  } finally {
    history.detach();
  }
}
```

`startRecording(worldOrStore, options?)` returns `Inspection<Recording>` with the usual busy check. Each recorder starts empty and collects the net Component changes of each committed transaction or standalone write. Pending edits wait for flush. Taking or discarding the Store's Change set leaves the history intact.

`RecordingOptions` defaults to `{ maxRecords: 1000, maxBytes: 1048576, previous: false, systems: false, maxMatchedIds: 0 }`. The byte limit covers UTF-8 JSON for retained Component data. Set it to zero for summaries. Each `RecordedChange` includes `sequence`, `commit`, `type: 'change'` and the fields of an inspected change. Enable `previous` for the original lifetime and data, or null on addition. Check `omitted` for `'data'` or `'previous'` when a value did not fit. Lifetimes remain available.

`read()` returns a detached `RecordingPage` with up to 100 records by default. Pass the last record's `sequence` as `after` to continue. A cursor below `evicted` means records were lost. `latest` and `bytes` report the latest sequence and retained payload size across all pages. A recorder stays `active` until detached, the Store closes or Restore or Fork replaces its World. An internal capture error leaves it `failed` with `error: 'capture_failed'` and an `errorKind` such as `'TypeError'`. Older runtimes without `Error.isError` report the thrown value's type. You can still read the retained records in either case.

### Recording System execution

Enable `systems` to follow direct Store Systems, engine Steps and Frame Systems. For example, log the callback result and transaction outcome separately for each execution in the next Frame.

```ts
const recording = startRecording(world, { systems: true, maxMatchedIds: 10 });
if (recording.status === 'ok') {
  const history = recording.value;
  try {
    loop.frame();
  } finally {
    history.detach();
    for (const entry of history.read().records) {
      if (entry.type === 'system') {
        console.log(entry.sequence, entry.name, entry.context, entry.matched);
      } else if (entry.type !== 'change') {
        console.log(entry.execution, entry.outcome);
      }
    }
  }
}
```

With `systems: true`, `Recording<RecordingEntry>` returns a `RecordingPage<RecordingEntry>`. Narrow each entry by `type`. Alongside `RecordedChange`, the union includes three records.

- `RecordedSystem` marks entry. Its `sequence` identifies this execution. Check `timeSource` before comparing `at` values. A direct call uses caller units even inside a Step. The optional enclosing Step or Frame has its own `context.at` and `context.attempt`. A retry gets a new attempt.
- `RecordedOutcome` gives the `execution` sequence, `durationMs` and callback outcome. Direct calls return the original value or throw the original error. A safe native check can add `promise: true` without handling rejection. Scheduled Steps record the awaited outcome.
- `RecordedTransaction` links a transactional execution to `committed`, `rolled_back` or `unknown`. After `unknown`, a retry or rollback can append a later outcome for the same `execution`. Use the highest `sequence` for the latest outcome. Match its non-null `commit` to the net changes. Two Systems in a Frame can share a commit. A link can outlive an evicted entry. Only the newest `maxRecords` unresolved links are kept.

Store Systems report the match count. A positive `maxMatchedIds` requests a prefix of `matches` in query order, each with `id` and `lifetime`. Frame Systems have `matched: null`. Names and match lists share the byte budget with Component data. Check `omitted` for missing names or incomplete lists.

## Queries: `src/entity/index.ts`

`QueryOptions`: `with`, `without`, `maybe` (included only when present), `where`, `orderBy`, `limit`, `offset`, `entity`, `asProxy`.

- `where` is a list of conditions, as in `odgn_ecs`: `[component, property, value]` for equality (`null` matches a missing value), or `[component, property, op, value]` with `op` one of `==`, `!=`, `<`, `<=`, `>`, `>=` and `in` (with a list). A condition implies its component. Values of different kinds never match: `1`, `true` and `"1"` are all unequal and have no order ([the rule](../../../../spec/store.md#queries)).
- Only `queryEntitiesSql` and `queryEntitySql` from `@odgn/ecs-sqlite` accept a World `where` written as raw SQL in which each component is joined under its own name: `'location.in = ?1'` with `args: [roomId]`. A dotted path into a `json` column (`meta.props.id`) becomes a JSON lookup.
- `orderBy`: `[[component, property, 'desc'?], …]`. Entity id breaks ties, and is the order without it.
- `with` narrows the result type: `query({ with: ['stats'] })!.stats` is typed.

## Changes and flush

All of these were checked against the code:

- **Field writes on any result are saved.** Every queried component is change-tracked, so `e.stats.hp = 7` then `flush()` writes it.
- **Assigning a component adds it; assigning `null` removes it.** `world.create` and query results are proxies that turn `e.tag = {…}` into `addComponent`. With `asProxy: false` a query returns plain objects, and such an assignment is lost.
- **Adding a component the entity has replaces it whole.** `addComponent`, `addComponents` and assignment all do this: fields left out take their declared default, or `null` (required fields with no default throw `missing_value`), and are not merged with the old value. `eid` is each component table's primary key, so an entity has at most one row per component.
- **Queries see unflushed changes.** Selection (`with`, `without`, `maybe`, `where`), ordering (`orderBy`), `offset` and `limit` all evaluate against pending writes, additions and removals, so `query`, `queryAll` and `queryIterator` agree before and after `flush()`. When nothing is pending, queries go straight to the store.
- **Raw SQL predicates see stored rows.** Until flush, a raw `where` such as `authenticated.eid IS NOT NULL` can still match an entity whose `authenticated` component was removed. The result omits the component and the removal stays pending. Use `with: ['authenticated']` to require it in the World.
- **Queries leave out entities deleted but not yet flushed.** After `world.delete(e)`, `query`, `queryAll` and `queryIterator` skip `e`, with `limit` and `offset` counting only the rest, and `world.get` returns `null`. Discarding the Change Scope that deleted it brings it back.
- The tracking lives in `component/helpers/make-tracked.ts`, and the dirty set is `world.dirtyEntities`.

## Change Scopes: `src/world/changes.ts`

A Change Scope groups pending changes so they can be kept or undone together. `@odgn/ecs-talk` opens one per NorthTalk Segment.

- `const scope = world.openChanges()`, then `scope.run(() => …)`: writes inside `run` (component sets, adds and removes, `world.create`, `world.delete`) join the scope. The first time it touches an entity, it records the entity's pending state.
- `scope.commit()` keeps the changes as ordinary pending changes for the next flush. `scope.discard()` puts every entity it touched back as it was, and removes the entities it created.
- An open scope holds the entities it touched. `flush()` leaves their changes pending, and a write to one from another scope or from outside any scope throws `ChangeConflictError`.
- `world.clone` and `world.copy` write through the Store straight away, bypassing pending changes, so a scope can't undo them.

## Query subscriptions: `src/store/subscriptions.ts`

`subscribeQuery(source, options?)` subscribes to committed query results on a `Store` or `World` (reading committed Store state only, never pending writes) without touching the Store's Change set (`spec/store.md#query-subscriptions`, ADR 0018).

- Accepts shared query options (`with`, `where`, `eids`, `orderBy`, `limit`), `offset` (default `0`), optional `select` (projected Component names), and bounded retention (`maxChanges` default `1000`, `maxBytes` default `1048576`). Returns `{ status: 'busy' }` during an open transaction/savepoint or active execution, or `{ status: 'ok', subscription, items }` with detached ordered `{ id, lifetime, components }` rows.
- `subscription.pull()` returns a coalesced detached `QueryDelta` (`left`, `entered`, `moved`, `updated` with 0-based final window indices), `{ status: 'resync_required', reason }` (`overflow`, `world_replaced`, `schema_changed`, or `unconfirmed_commit`), `{ status: 'busy' }`, `{ status: 'disposed' }`, or `{ status: 'failed', error: 'subscription_failed', errorKind }`.
- `subscription.resync()` re-runs the query, resets the baseline and returns fresh detached `items` (valid on both `resync_required` and `active` handles). `subscription.dispose()` detaches and frees state idempotently. `subscription.status` reports `'active' | 'resync_required' | 'disposed' | 'failed'`.

## Systems: `src/store/system.ts`

A System is a `name`, an interval (`every`), a store `query`, an optional `select` and a `run(entities, context)` function, as `OdgnEcs.System` (Hero World ADRs 0018 and 0020). The store keeps no clock and runs nothing itself: the caller supplies the time.

- `dueSystems(store, systems, now)`: the Systems due at `now`, in the order given. A System it hasn't seen is armed at `now`, so it first runs one interval later. One that missed several intervals runs once.
- `runSystem(store, system, now, context)`: runs it over its entities inside the caller's transaction, records `now` as its last run in `ecs_systems`, and returns what `run` returns.
- `armSystems(store, systems, now)` arms Systems when a World starts. `nextDue(store, systems)` gives when the first armed one is next due.

`corpus/systems/` holds the cases both languages run.

## Events: `src/events/index.ts`

- `scheduleEvent(world, type, payload, at?)` stores an `event` component entity.
- `runEvents(world, 'move:*', fn, { flush? })` runs `fn` on each due event whose type matches, deletes it unless `fn` returns false, and flushes unless `flush` is false. The caller runs it when it chooses; events are TypeScript-only (Hero World ADR 0020), so it isn't a System. The world must register the `event` component.

## Frame loop: `src/loop/`

A free-running game loop, TypeScript-only like Events (Hero World ADR 0019). `createFrameLoop(world, systems, { frameMs, changes, discardEvery })` returns `frame()`, which advances World time by `frameMs` (1000 / 60 by default), runs each due FrameSystem in order, and flushes once, so a Frame is one commit. It returns how long each part took. The caller decides when to call it.

- A FrameSystem is `{ name, every?, run(world, frameMs) }`. It works through the World's proxies, so it sees what earlier FrameSystems in the Frame changed. This is unlike a store System, which reads committed rows and records each run in `ecs_systems`. One with `every` first runs one interval later, then once per interval. When each one last ran is kept in memory, not in the World.
- Run Events inside a Frame with `runEvents(…, { flush: false })`, so they commit with it.
- Rolling back an enclosing transaction or savepoint restores each loop’s schedule and Frame count along with World time. This also applies to loops created inside that transaction. Only Frames that survive rollback count towards `discardEvery`. Effects outside the World, such as logging from a System, remain the Host’s responsibility.
- A loop takes no change sets, so by default it clears the recorded changes every `discardEvery` Frames (60), or they would pile up. With `changes: 'keep'` it leaves them for a caller that calls `takeChanges` itself.
- `examples/arcade` runs a game on it, and `bun run bench` there measures Frame times.
