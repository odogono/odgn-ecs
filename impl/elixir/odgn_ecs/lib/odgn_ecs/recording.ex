defmodule OdgnEcs.Recording do
  @moduledoc """
  A bounded history of committed Component changes. Attach through
  `OdgnEcs.Inspect.start_recording/2` between executions. Serialise access
  through the Writer. The attaching process owns the history until it exits
  or calls `dispose/1`, even if the World closes first.
  """
  alias OdgnEcs.Component

  @opaque t :: %__MODULE__{table: :ets.tid(), cache: :ets.tid()}
  defstruct [:table, :cache]

  @type recorded_change :: %{
          required(:type) => :change,
          required(:sequence) => pos_integer(),
          required(:commit) => pos_integer(),
          required(:id) => OdgnEcs.eid(),
          required(:component) => String.t(),
          required(:lifetime) => String.t(),
          required(:kind) => :added | :changed | :removed,
          optional(:data) => OdgnEcs.data() | nil,
          optional(:previous) =>
            %{required(:lifetime) => String.t(), optional(:data) => OdgnEcs.data()} | nil,
          required(:omitted) => [:data | :previous]
        }
  @type page :: %{
          optional(:error_kind) => String.t(),
          status: :active | :detached | :failed,
          error: nil | :capture_failed,
          latest: non_neg_integer(),
          evicted: non_neg_integer(),
          bytes: non_neg_integer(),
          records: [recorded_change()]
        }

  @max_safe 9_007_199_254_740_991
  defp valid?(n), do: is_integer(n) and n >= 0 and n <= @max_safe

  @doc false
  def attach(world, opts) do
    max_records = Keyword.get(opts, :max_records, 1000)
    max_bytes = Keyword.get(opts, :max_bytes, 1_048_576)
    previous = Keyword.get(opts, :previous, false)

    unless valid?(max_records) and max_records > 0 and valid?(max_bytes) and is_boolean(previous),
      do: raise(ArgumentError, "Invalid Recording options")

    table = :ets.new(:odgn_ecs_recording, [:set, :public])
    handle = %__MODULE__{table: table, cache: world.cache}

    state = %{
      status: :active,
      error: nil,
      frames: [],
      latest: 0,
      evicted: 0,
      bytes: 0,
      commits: 0,
      previous: previous,
      max_records: max_records,
      max_bytes: max_bytes
    }

    :ets.insert(table, {:state, state})
    :ets.insert(world.cache, {:recorders, [handle | attached(world.cache)]})
    handle
  end

  @doc "Read up to :limit records (default 100) strictly after :after (default 0)."
  @spec read(t(), keyword()) :: page()
  def read(%__MODULE__{table: table} = handle, opts \\ []) do
    cursor = Keyword.get(opts, :after, 0)
    limit = Keyword.get(opts, :limit, 100)

    unless valid?(cursor) and valid?(limit),
      do: raise(ArgumentError, "Invalid Recording cursor or limit")

    s = state(handle)
    first = max(cursor, s.evicted) + 1
    last = min(s.latest, first + limit - 1)
    records = for seq <- first..last//1, do: :ets.lookup_element(table, seq, 2)

    Map.take(s, [:status, :error, :error_kind, :latest, :evicted, :bytes])
    |> Map.put(:records, records)
  end

  @doc "Stop collecting. Retained records remain readable."
  @spec detach(t()) :: :ok
  def detach(handle), do: stop(handle, :detached)

  @doc "Detach and free the history. Call in the attaching process."
  @spec dispose(t()) :: :ok
  def dispose(handle) do
    detach(handle)
    :ets.delete(handle.table)
    :ok
  end

  defp attached(cache) do
    :ets.lookup_element(cache, :recorders, 2, [])
  rescue
    ArgumentError -> []
  end

  defp state(handle), do: :ets.lookup_element(handle.table, :state, 2)
  defp save(handle, state), do: :ets.insert(handle.table, {:state, state})

  defp stop(handle, status, diagnostic \\ %{}) do
    try do
      s = state(handle)

      if s.status == :active do
        error = if status == :failed, do: :capture_failed
        save(handle, Map.merge(%{s | status: status, error: error, frames: []}, diagnostic))
      end
    rescue
      ArgumentError -> :ok
    end

    :ets.insert(handle.cache, {:recorders, List.delete(attached(handle.cache), handle)})
    :ok
  rescue
    ArgumentError -> :ok
  end

  # Neither a dead table owner nor an error collecting one Recording can
  # interfere with another Recording or the Host's operation.
  defp guard_capture(handle, fun) do
    case state(handle) do
      %{status: :active} = s -> fun.(s)
      _ -> nil
    end
  catch
    kind, reason ->
      stop(handle, :failed, %{error_kind: error_kind(kind, reason)})
      nil
  end

  # Never retain an arbitrary reason or invoke a Host exception formatter.
  defp error_kind(:error, %{__exception__: true, __struct__: mod}) when is_atom(mod),
    do: Atom.to_string(mod)

  defp error_kind(:error, :badarith), do: "ArithmeticError"
  defp error_kind(:error, :badarg), do: "ArgumentError"
  defp error_kind(kind, _), do: Atom.to_string(kind)

  @doc false
  def boundary(world, event) do
    for handle <- attached(world.cache) do
      guard_capture(handle, fn s -> boundary(world, handle, s, event) end)
    end

    :ok
  end

  defp boundary(_, handle, _, :close), do: detach(handle)

  # A commit can succeed before its acknowledgement is lost. Keep notes
  # only when the Host can still retry or roll back the transaction.
  defp boundary(world, handle, s, :unconfirmed) do
    unless world.backend.in_transaction?(world.state), do: save(handle, %{s | frames: []})
  end

  defp boundary(_, handle, s, {:open, name}) do
    save(handle, %{s | frames: [frame(name) | s.frames]})
  end

  # Memory accepts a commit without an open transaction.
  defp boundary(_, _, %{frames: []}, {action, _}) when action in [:commit, :rollback], do: :ok

  defp boundary(world, handle, s, {action, name}) do
    {inner, [target | rest]} =
      case name do
        :transaction -> Enum.split(s.frames, -1)
        {:savepoint, _} -> Enum.split_while(s.frames, &(&1.name != name))
      end

    cond do
      action == :rollback ->
        save(handle, %{s | frames: rest})

      target.name == :replacement ->
        detach(handle)

      true ->
        merged = Enum.reduce(inner, target, &merge/2)
        accept(world, handle, %{s | frames: rest}, merged)
    end
  end

  defp frame(name), do: %{name: name, notes: %{}, bytes: 0}

  defp merge(child, parent) do
    %{parent | notes: Map.merge(child.notes, parent.notes), bytes: child.bytes + parent.bytes}
  end

  @doc false
  def prepare(world, operation) do
    for handle <- attached(world.cache),
        batch = guard_capture(handle, fn s -> prepare(world, operation, s) end),
        do: {handle, batch}
  end

  # Install only after the backend accepts the entire atomic operation.
  @doc false
  def complete(world, batches) do
    for {handle, batch} <- batches do
      guard_capture(handle, fn s -> accept(world, handle, s, batch) end)
    end

    :ok
  end

  defp prepare(world, operation, s) do
    unless Enum.any?(s.frames, &(&1.name == :replacement)) do
      available = s.max_bytes - Enum.sum_by(s.frames, & &1.bytes)

      Enum.reduce(touches(world, operation), frame(nil), fn {id, name, before}, batch ->
        key = {id, name}

        if Map.has_key?(batch.notes, key) or Enum.any?(s.frames, &Map.has_key?(&1.notes, key)) do
          batch
        else
          lifetime = if before, do: lifetime(world, id)
          bytes = if before && s.previous, do: size(before), else: 0
          keep = s.previous and batch.bytes + bytes <= available
          note = {lifetime, if(keep, do: before)}

          %{
            batch
            | notes: Map.put(batch.notes, key, note),
              bytes: batch.bytes + if(keep, do: bytes, else: 0)
          }
        end
      end)
    end
  end

  defp touches(world, {:write, component, rows}) do
    # A batch may change a Component and restore its data in the same write.
    Stream.flat_map(rows, fn {id, values} ->
      before = OdgnEcs.get(world, id, component.name)

      if before == nil or not Component.same_values?(component, before, values),
        do: [{id, component.name, before}],
        else: []
    end)
  end

  defp touches(world, {:remove, id, name}) do
    case OdgnEcs.get(world, id, name) do
      nil -> []
      before -> [{id, name, before}]
    end
  end

  defp touches(world, {:delete, id}) do
    edges =
      for {name, definition} <- OdgnEcs.definitions(world),
          %{type: :eid, name: prop, on_delete: action} <- definition.columns,
          action in [:cascade, :nullify],
          do: {name, prop, action}

    Stream.unfold({[id], MapSet.new([id])}, fn
      {[], _} ->
        nil

      {[target | queue], seen} ->
        links =
          for {name, prop, action} <- edges,
              holder <- OdgnEcs.query(world, where: [{name, prop, target}]),
              do: {action, holder, name}

        next =
          for {:cascade, holder, _} <- links,
              not MapSet.member?(seen, holder),
              into: MapSet.new(),
              do: holder

        own = for {name, _} <- OdgnEcs.components(world, target), do: {target, name}

        nullified =
          for {:nullify, holder, name} <- links,
              do: {holder, name}

        {own ++ nullified, {MapSet.to_list(next) ++ queue, MapSet.union(seen, next)}}
    end)
    # Give the same previous values priority regardless of cascade traversal.
    |> Enum.flat_map(& &1)
    |> Enum.uniq()
    |> Enum.sort()
    |> Stream.map(fn {eid, name} -> {eid, name, OdgnEcs.get(world, eid, name)} end)
  end

  defp lifetime(world, id) do
    {:ok, generation} = OdgnEcs.entity_generation(world, id)
    OdgnEcs.Inspect.identity(world, id, generation).lifetime
  end

  defp size(value), do: byte_size(JSON.encode!(value))

  defp accept(_, handle, %{frames: [parent | rest]} = s, batch) do
    save(handle, %{s | frames: [merge(batch, parent) | rest]})
  end

  defp accept(world, handle, s, batch) do
    # Empty commits and cancelled additions must still pop the outer frame.
    save(handle, s)
    commit = s.commits + 1

    batch.notes
    |> Enum.sort()
    |> Enum.reduce(s, fn {{id, name}, {original, previous}}, acc ->
      data = OdgnEcs.get(world, id, name)

      if data || original do
        kind =
          cond do
            data == nil -> :removed
            original == nil -> :added
            true -> :changed
          end

        entry = %{
          type: :change,
          sequence: acc.latest + 1,
          commit: commit,
          component: name,
          id: id,
          lifetime: if(data, do: lifetime(world, id), else: original),
          kind: kind,
          omitted: []
        }

        {entry, bytes} = payload(entry, data, original, previous, s)
        append(handle, %{acc | commits: commit}, entry, bytes)
      else
        acc
      end
    end)
  end

  defp payload(entry, data, original, previous, s) do
    bytes = if data, do: size(data), else: 0

    {entry, bytes} =
      if bytes <= s.max_bytes,
        do: {Map.put(entry, :data, data), bytes},
        else: {%{entry | omitted: [:data]}, 0}

    cond do
      not s.previous ->
        {entry, bytes}

      is_nil(original) ->
        {Map.put(entry, :previous, nil), bytes}

      previous && bytes + size(previous) <= s.max_bytes ->
        {Map.put(entry, :previous, %{lifetime: original, data: previous}), bytes + size(previous)}

      true ->
        {Map.put(%{entry | omitted: entry.omitted ++ [:previous]}, :previous, %{
           lifetime: original
         }), bytes}
    end
  end

  defp append(handle, s, entry, bytes) do
    s = evict(handle.table, s, bytes)
    :ets.insert(handle.table, {entry.sequence, entry, bytes})
    s = %{s | latest: entry.sequence, bytes: s.bytes + bytes}
    save(handle, s)
    s
  end

  defp evict(table, s, bytes)
       when s.latest - s.evicted >= s.max_records or s.bytes + bytes > s.max_bytes do
    seq = s.evicted + 1
    [{_, _, cost}] = :ets.take(table, seq)
    evict(table, %{s | evicted: seq, bytes: s.bytes - cost}, bytes)
  end

  defp evict(_, s, _), do: s
end
