# OdgnEcsEngine

The `odgn_ecs` package includes the engine. Use `OdgnEcsEngine.new(world)` for transactional Steps, Systems and Host timers. Pass options directly, as in `OdgnEcsEngine.new(world, systems: systems)`. For Script Deliveries, add [`odgn_ecs_talk`](../odgn_ecs_talk) and provide the adapter.

```elixir
{:ok, talk} = OdgnEcsTalk.start(world, capabilities: [&OdgnEcsTalk.Timers.capability/1])
engine = OdgnEcsEngine.new(world, talk, systems: systems, on_step: &publish/1)

# one Step: a list of Deliveries, or a function of the Step's handle
{{:ok, output}, engine} = OdgnEcsEngine.step(engine, [%OdgnEcsEngine.Delivery{to: eid, message: "ring"}], at: now_ms)

# runs each due timer, NorthTalk's deadline and each due System as a Step of its own
engine = OdgnEcsEngine.advance(engine, now_ms)
OdgnEcsEngine.next_deadline(engine)
```

The engine has no process and keeps no clock: the Host owns both, and gives it World time. World time must be an integer from `0` to `8,060,514,454,740` ms inclusive (the last whole millisecond whose timer instant in microseconds since the Unix epoch stays within ±(2^53 − 1), falling in 2255). Passing an invalid start `:world_time` to `new/3`, `:at` to `step/3`, time to `advance/2`, or value to `OdgnEcsEngine.Tables.put_world_time/2` — including negatives, floats, or values above the bound — raises `ArgumentError` before anything is written. Scheduling a timer with `at` outside `−9,007,199,254,740,991..9,007,199,254,740,000` µs raises `ArgumentError` in the same way. See `OdgnEcsEngine`'s module doc for the hook, Waiting inputs, how a failed Step rolls back, and the order `advance/2` runs things due at the same World time. Custom adapters may implement the optional `begin_step/1`, `commit_step/1`, and `rollback_step/1` callbacks on `OdgnEcsEngine.Adapter` (as `OdgnEcsTalk` does) so a rolled-back Step discards Script work it admitted.

With [System recording](README.md#recording-system-execution) enabled, a System scheduled by `advance/2` uses engine World time. Calling `OdgnEcs.System.run/4` directly inside a Step still uses caller time. The callback can return successfully and the Step can later roll back. Check both outcomes.

## Tables

The engine keeps World time in `ecs_engine_meta`, timers in `ecs_engine_timers` and Waiting inputs in `ecs_engine_waiting` ([Hero World ADR 0022](https://github.com/odogono/hero-world/blob/11d23159c8c2eb1efe4df7e713d2192ec3879844/docs/adr/0022-the-engine-owns-its-tables.md)). `OdgnEcsEngine.Timers.schedule/2` stores encoded arguments and defaults to the empty list. Use `OdgnEcsTalk.Timers.schedule/2` to supply NorthTalk Values. A timer goes with the entity that owns it. A World whose timers were `talk_timer` entities has them moved into the table when the engine's tables are made.
