# odgn_ecs_sqlite

Optional SQLite storage backend (`OdgnEcs.SQLite`), SQL helpers (`OdgnEcs.SQL`), and World file format inspection (`OdgnEcs.SQLite.Format`) for `odgn_ecs` (ADR 0004).

Adding `{:odgn_ecs_sqlite, "~> 0.2.0"}` enables path-based `OdgnEcs.open("world.db")` and `OdgnEcs.open(":memory:")` as well as `OdgnEcs.storage_format/1`.
