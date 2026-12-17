# Moving to ODGN ECS 0.3.0

**Back up existing World files before the first writable open.** Opening an older file upgrades it in place to format 2. To try the upgrade, use a working copy and keep the original offline.

## Choose the packages

Use the same 0.3.0 release for each library. The core now includes EDL and the engine. Remove `@odgn/ecs-engine`, `odgn_ecs_engine` and `odgn_edl`. Import TypeScript engine functions from `@odgn/ecs/engine`. The Elixir modules retain their names. See [the package changes](adr/0003-package-the-store-edl-and-engine-together.md).

| Need | npm | Mix dependency |
| --- | --- | --- |
| Private memory, EDL and Steps | `@odgn/ecs@0.3.0` | `{:odgn_ecs, "== 0.3.0"}` |
| SQLite files or SQL | add `@odgn/ecs-sqlite@0.3.0` | `{:odgn_ecs_sqlite, "== 0.3.0"}` |
| NorthTalk Scripts on either backend | add `@odgn/ecs-talk@0.3.0` | `{:odgn_ecs_talk, github: "odogono/odgn-ecs", tag: "v0.3.0", subdir: "impl/elixir/odgn_ecs_talk"}` |

These are the coordinates for the release. Before publication, use [the checkout instructions](../README.md#quick-start-the-store-alone). Mnesia is outside this release.

## Private memory

Each open creates an independent World. Closing it discards its state. The core needs no SQLite driver, WASM files or NorthTalk. The TypeScript example works in Bun, Node.js and browser bundles on the main thread or in a Worker.

```ts
import { createWorld } from '@odgn/ecs/world';
import { createEntity } from '@odgn/ecs/store';

const world = await createWorld([]);
const id = createEntity(world.store);
await world.close();
```

```elixir
{:ok, world} = OdgnEcs.open()
{:ok, id} = OdgnEcs.create(world)
:ok = OdgnEcs.close(world)
```

## Select SQLite explicitly

Install the SQLite package for your language. A path selects SQLite, including the special path `:memory:` for a temporary SQLite database. A missing backend gives `unavailable_backend`. The Host must handle this error to avoid losing writes intended for a file.

```ts
import { createWorld } from '@odgn/ecs/world';
import { DatabaseType, registerSqliteBackend } from '@odgn/ecs-sqlite';

registerSqliteBackend();
const world = await createWorld([], { type: DatabaseType.BUN, path: 'world.db' });
```

For an existing driver connection, pass `{ backend: sqliteBackend(db) }` to `createWorld`, or call `openSqliteStore(db)` for a Store. Import these helpers and `createDatabase` from `@odgn/ecs-sqlite` in place of the old core database imports.

```elixir
{:ok, world} = OdgnEcs.open("world.db", backend: OdgnEcs.SQLite)
```

Elixir selects the same backend with `OdgnEcs.open("world.db")`. Keep the process that opened the World alive while using it.

### Browser Worker

Bundle this module as a Worker and start it with `new Worker('/worker.js', { type: 'module' })`. Serve the page with `Cross-Origin-Opener-Policy: same-origin` and `Cross-Origin-Embedder-Policy: require-corp`. Copy `sqlite3.wasm` and `sqlite3-opfs-async-proxy.js` from the installed `@sqlite.org/sqlite-wasm/dist/` beside the bundle that loads them.

```ts
import { createWorld } from '@odgn/ecs/world';
import { DatabaseType, registerSqliteBackend } from '@odgn/ecs-sqlite';

registerSqliteBackend();
const world = await createWorld([], {
  type: DatabaseType.WASM, opfs: true, path: '/world.db'
});
self.postMessage('ready');
```

OPFS persistence requires a Worker. For temporary SQLite use `{ type: DatabaseType.WASM, path: ':memory:' }`. For private memory omit the SQLite import, registration, options and assets entirely.

## Replace connection and SQL access

| Previous use | 0.3.0 replacement |
| --- | --- |
| TypeScript World or Store database field | `sqliteDb(world)` or `sqliteDb(store)` from `@odgn/ecs-sqlite` |
| Store predicates written in SQL | `querySql(store, { sql: { where: 'e.eid = ?1', args: [id] } })` or `selectSql(store, names, options)` |
| World query with a SQL string | `queryEntitiesSql(world, { with: ['position'], where: 'position.x < ?1', args: [3] })` or `queryEntitySql` |
| TypeScript SQLite file helpers | Import `saveWorld`, `loadWorld` and `storageFormat` from `@odgn/ecs-sqlite` |
| Elixir `world.conn` | `conn = OdgnEcs.SQLite.conn!(world)` then e.g. `OdgnEcs.SQL.all!(conn, "SELECT eid FROM entities WHERE eid = ?1", [id])` |

Keep portable filters as conditions such as `where: [['position', 'x', '<', 3]]` in TypeScript or `where: [{"position", "x", :<, 3}]` in Elixir. Use Host collections for transactional data that must transfer between backends. Custom SQL tables need an explicit transfer mapping.

## Upgrade a file and plan recovery

1. Stop Writers. Inspect before opening a World. Use `OdgnEcs.storage_format("world.db")` or `storageFormat(db)` on a raw connection opened with `await createDatabase({ type: DatabaseType.BUN, path: 'world.db', readonly: true })`. Close that connection. A marked or unmarked format 1 World reports `older`. Stop on a newer format or an inspection error.
2. Take a consistent SQLite backup, including committed changes still in the WAL. Use SQLite's backup facility or close all connections after a successful checkpoint before copying the file. Verify the backup opens with the old application.
3. Open the working copy read-write with 0.3.0. The upgrade adds World metadata and Host collections, assigns a UUID and writes `user_version = 2` last in the transaction. Failure rolls the upgrade back. A read-only open cannot assign the ID. Check the format again, reopen and verify the expected Entities and engine state before resuming writes.
4. Keep one authoritative copy. Independent upgrades of format 1 copies generate different World IDs. A copy made after upgrade retains the ID. Use Fork for an independent World.
5. To roll back, stop the new Writer and restore the pre-upgrade backup with the previous application. There is no downgrade. Changing the marker cannot undo the schema changes. Writes made since the backup need separate recovery.

See [the storage contract](../spec/storage.md#the-format) for marker handling and compatibility.
