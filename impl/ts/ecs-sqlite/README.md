# @odgn/ecs-sqlite

Optional SQLite storage backend (`sqliteBackend`), Bun and browser WASM drivers (`createDatabase`, `DatabaseType`), raw SQL queries (`selectSql`, `querySql`), World file format inspection (`storageFormat`), and file helpers (`saveWorld`, `loadWorld`) for `@odgn/ecs` (ADR 0004).

Install alongside `@odgn/ecs` when you want persistent or file-backed SQLite Worlds. Call `registerSqliteBackend()` to enable path-based `createWorld(defs, { path })` opens, or pass `{ backend: sqliteBackend(db) }` explicitly.
