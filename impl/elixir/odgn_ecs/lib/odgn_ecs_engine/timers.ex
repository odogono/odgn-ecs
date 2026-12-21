defmodule OdgnEcsEngine.Timers do
  @moduledoc """
  Durable timers on World time, stored through the World's Store backend
  (Hero World ADR 0022). The adapter supplies the Script Capability.

  A timer belongs to an entity, its owner, and goes when the owner is
  deleted. It is scoped to its owner, a script name and its own name:
  storing one with the same three replaces it atomically. A Script's timers
  are stored under its name (an atom's, for a copy) and are delivered to
  their owner when due; a Host keeps timers of its own under a script name
  of its choosing and handles them itself (`OdgnEcsEngine.new/3`'s `:timers`).

  Each timer is a map with string keys: `"id"`, `"owner"`, `"script"`,
  `"name"`, `"at"` (microseconds since the Unix epoch, as
  `OdgnEcsEngine.instant_us/1` gives World time), `"message"` and `"args"`
  (encoded).
  """

  @doc "Whether `at` is a valid timer instant in microseconds since the Unix epoch."
  def valid_at?(at), do: OdgnEcsEngine.Tables.valid_timer_at?(at)

  @doc """
  Stores a timer, atomically replacing one of the same owner, script and name.
  `at` is in microseconds. Supply encoded `args` (default `"[]"`), or use
  `OdgnEcsTalk.Timers.schedule/2` to encode NorthTalk Values.
  """
  def schedule(
        %OdgnEcs{backend: backend, state: state},
        %{owner: owner, script: script, name: name} = t
      ) do
    at = OdgnEcsEngine.Tables.check_timer_at!(t.at)
    args = Map.get(t, :args, "[]")
    unless is_binary(args), do: raise(ArgumentError, "timer args must be encoded")

    {:ok, _id} =
      backend.engine_schedule_timer(state, %{
        owner: owner,
        script: script,
        name: name,
        at: at,
        message: t.message,
        args: args
      })

    :ok
  end

  @doc "Removes the timer of this owner, script and name, if there is one."
  def cancel(%OdgnEcs{backend: backend, state: state}, owner, script, name),
    do: backend.engine_cancel_timer(state, owner, script, name)

  @doc "The timers due at or before `now_us`, earliest first, then oldest first."
  def due(%OdgnEcs{backend: backend, state: state}, now_us),
    do: backend.engine_list_timers(state, due_at: now_us)

  @doc "Every timer stored under `script`, oldest first."
  def timers(%OdgnEcs{backend: backend, state: state}, script),
    do: backend.engine_list_timers(state, script: script)

  @doc "Every timer, oldest first."
  def all(%OdgnEcs{backend: backend, state: state}),
    do: backend.engine_list_timers(state, [])

  @doc "Every timer `owner` has, oldest first."
  def owned_by(%OdgnEcs{backend: backend, state: state}, owner),
    do: backend.engine_list_timers(state, owner: owner)

  @doc "Whether the exact scheduled timer `id` still exists."
  def exists?(%OdgnEcs{backend: backend, state: state}, id),
    do: backend.engine_list_timers(state, id: id) != []

  @doc "When the earliest timer falls due, in microseconds, or `nil` if there is none."
  def next_at(%OdgnEcs{backend: backend, state: state}),
    do: backend.engine_next_timer_at(state)

  @doc "Removes a timer, as `due/2` gave it, without delivering it."
  def remove(%OdgnEcs{backend: backend, state: state}, %{"id" => id}),
    do: backend.engine_remove_timer(state, id)

  @doc "Removes a due timer and delivers its message to its owner."
  def fire(nil, _timer), do: raise(ArgumentError, "Delivery requires an adapter")

  def fire(%adapter{world: world} = talk, %{"owner" => owner} = timer) do
    :ok = remove(world, timer)
    adapter.deliver(talk, owner, timer["message"], adapter.timer_args(timer["args"]), [])
  end
end
