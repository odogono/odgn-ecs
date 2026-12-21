# odgn_ecs_sqlite

Optional SQLite storage backend (`OdgnEcs.SQLite`), SQL helpers (`OdgnEcs.SQL`), and World file format inspection (`OdgnEcs.SQLite.Format`) for `odgn_ecs` (ADR 0004).

The backend supports [`OdgnEcs.Inspect`](../odgn_ecs/README.md#read-only-inspection) on an open World with SQLite query-only mode enabled. Inspecting schedules leaves missing tables uninitialised, and inspecting the Change set leaves its temporary rows intact.

Adding `{:odgn_ecs_sqlite, "~> 0.5.0"}` enables path-based `OdgnEcs.open("world.db")` and `OdgnEcs.open(":memory:")` as well as `OdgnEcs.storage_format/1`.
