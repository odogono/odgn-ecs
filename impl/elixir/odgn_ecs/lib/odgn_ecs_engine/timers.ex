defmodule OdgnEcsEngine.Timers do
  @moduledoc """
  Durable timers on World time, kept in the engine's `ecs_engine_timers`
  table (ADR 0022). The adapter supplies the Script Capability.

  A timer belongs to an entity, its owner, and goes when the owner is
  deleted. It is scoped to its owner, a script name and its own name:
  storing one with the same three replaces it. A Script's timers are stored
  under its name (an atom's, for a copy) and are delivered to their owner
  when due; a Host keeps timers of its own under a script name of its
  choosing and handles them itself (`OdgnEcsEngine.new/3`'s `:timers`).

  Each timer is a map with string keys: `"id"`, `"owner"`, `"script"`,
  `"name"`, `"at"` (microseconds since the Unix epoch, as
  `OdgnEcsEngine.instant_us/1` gives World time), `"message"` and `"args"`
  (encoded).
  """

  alias OdgnEcs.SQL

  @columns "id, owner, script, name, at, message, args"

  @doc """
  Stores a timer, replacing one of the same owner, script and name. `at` is
  in microseconds. Supply encoded `args` (default `"[]"`), or use
  `OdgnEcsTalk.Timers.schedule/2` to encode NorthTalk Values.
  """
  def schedule(%OdgnEcs{} = world, %{owner: owner, script: script, name: name} = t) do
    conn = OdgnEcs.SQLite.conn!(world)

    args = Map.get(t, :args, "[]")
    unless is_binary(args), do: raise(ArgumentError, "timer args must be encoded")
    :ok = cancel(world, owner, script, name)

    SQL.run!(
      conn,
      "INSERT INTO ecs_engine_timers (owner, script, name, at, message, args) " <>
        "VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
      [owner, script, name, t.at, t.message, args]
    )

    :ok
  end

  @doc "Removes the timer of this owner, script and name, if there is one."
  def cancel(%OdgnEcs{} = world, owner, script, name) do
    conn = OdgnEcs.SQLite.conn!(world)

    SQL.run!(
      conn,
      "DELETE FROM ecs_engine_timers WHERE owner = ?1 AND script = ?2 AND name = ?3",
      [owner, script, name]
    )

    :ok
  end

  @doc "The timers due at or before `now_us`, earliest first, then oldest first."
  def due(%OdgnEcs{} = world, now_us),
    do: select(OdgnEcs.SQLite.conn!(world), "WHERE at <= ?1 ORDER BY at, id", [now_us])

  @doc "Every timer stored under `script`, oldest first."
  def timers(%OdgnEcs{} = world, script),
    do: select(OdgnEcs.SQLite.conn!(world), "WHERE script = ?1 ORDER BY id", [script])

  @doc "Every timer, oldest first."
  def all(%OdgnEcs{} = world), do: select(OdgnEcs.SQLite.conn!(world), "ORDER BY id", [])

  @doc "Every timer `owner` has, oldest first."
  def owned_by(%OdgnEcs{} = world, owner),
    do: select(OdgnEcs.SQLite.conn!(world), "WHERE owner = ?1 ORDER BY id", [owner])

  @doc "When the earliest timer falls due, in microseconds, or `nil` if there is none."
  def next_at(%OdgnEcs{} = world) do
    conn = OdgnEcs.SQLite.conn!(world)

    case SQL.one!(conn, "SELECT min(at) FROM ecs_engine_timers") do
      [at] -> at
      nil -> nil
    end
  end

  @doc "Removes a timer, as `due/2` gave it, without delivering it."
  def remove(%OdgnEcs{} = world, %{"id" => id}) do
    conn = OdgnEcs.SQLite.conn!(world)

    SQL.run!(conn, "DELETE FROM ecs_engine_timers WHERE id = ?1", [id])
    :ok
  end

  @doc "Removes a due timer and delivers its message to its owner."
  def fire(nil, _timer), do: raise(ArgumentError, "Delivery requires an adapter")

  def fire(%adapter{world: world} = talk, %{"owner" => owner} = timer) do
    :ok = remove(world, timer)
    adapter.deliver(talk, owner, timer["message"], adapter.timer_args(timer["args"]), [])
  end

  defp select(conn, where, params) do
    for [id, owner, script, name, at, message, args] <-
          SQL.all!(conn, "SELECT #{@columns} FROM ecs_engine_timers #{where}", params) do
      %{
        "id" => id,
        "owner" => owner,
        "script" => script,
        "name" => name,
        "at" => at,
        "message" => message,
        "args" => args
      }
    end
  end
end
