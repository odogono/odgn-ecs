defmodule OdgnEcs.Inspect do
  @moduledoc """
  Read-only inspection through the active Writer. Call between executions.
  Reads return `{:error, :busy}` during execution or an open Store transaction
  or savepoint, before checking Writer authority or validating arguments.
  Mnesia authority errors are returned unchanged. Keep the opener alive.
  If its ETS tables are lost, inspection returns `{:error, :unavailable}` instead
  of guessing an Entity lifetime.

  Lists accept `:offset` (default 0) and `:limit` (default 100). Each call
  reads the current World. Lifetime identifiers are opaque and local to one
  open Store. Compare them before following an old Entity ID.

      {:ok, world} = OdgnEcs.open()
      {:ok, id} = OdgnEcs.create(world)
      {:ok, [%{id: ^id, lifetime: lifetime}]} = OdgnEcs.Inspect.entities(world)
      {:ok, %{lifetime: ^lifetime, components: %{}}} = OdgnEcs.Inspect.entity(world, id)
      :ok = OdgnEcs.close(world)
  """

  alias OdgnEcs.{Component, Error, Mnesia}

  @type identity :: %{id: OdgnEcs.eid(), lifetime: String.t()}
  @type entity :: %{
          id: OdgnEcs.eid(),
          lifetime: String.t(),
          components: %{String.t() => OdgnEcs.data()},
          definition_name: String.t() | nil,
          lineage: [String.t()]
        }
  @type inspected_reference :: %{
          holder: identity(),
          component: String.t(),
          property: String.t(),
          on_delete: :restrict | :cascade | :nullify,
          target: identity()
        }
  @type inspected_change :: %{
          id: OdgnEcs.eid(),
          lifetime: String.t(),
          component: String.t(),
          kind: :added | :changed | :removed,
          data: OdgnEcs.data() | nil
        }
  @type inspected_schedule :: %{
          name: String.t(),
          every: pos_integer(),
          time_source: :caller | :engine,
          recorded_at: integer() | nil,
          next_due: integer() | nil
        }
  @type result(value) :: {:ok, value} | {:error, :busy | :unavailable | Error.t()}

  @doc "Record committed Component changes and optionally System executions with `systems: true`."
  @spec start_recording(OdgnEcs.t(), keyword()) :: result(OdgnEcs.Recording.t())
  def start_recording(world, opts \\ []) do
    read(world, fn -> OdgnEcs.Recording.attach(world, opts) end)
  end

  @doc "A page of Component Definitions in ascending name order."
  @spec definitions(OdgnEcs.t(), keyword()) :: result([Component.t()])
  def definitions(world, opts \\ []) do
    read(world, fn ->
      {offset, limit} = page(opts)

      world
      |> OdgnEcs.definitions()
      |> Map.values()
      |> Enum.sort_by(& &1.name)
      |> Enum.slice(offset, limit)
    end)
  end

  @doc "Matching identities in Store query order. Accepts the options of OdgnEcs.query/2 plus :offset."
  @spec entities(OdgnEcs.t(), keyword()) :: result([identity()])
  def entities(world, opts \\ []) do
    read(world, fn ->
      {offset, limit} = page(opts)
      query = opts |> Keyword.delete(:offset) |> Keyword.put(:limit, offset + limit)
      world |> OdgnEcs.query(query) |> Enum.drop(offset) |> Enum.map(&identity(world, &1))
    end)
  end

  @doc "One Entity with its Components, Definition name and Lineage, or {:ok, nil} if absent."
  @spec entity(OdgnEcs.t(), OdgnEcs.eid()) :: result(entity() | nil)
  def entity(world, id) do
    read(world, fn ->
      if OdgnEcs.exists?(world, id) do
        components = OdgnEcs.components(world, id)

        Map.merge(identity(world, id), %{
          components: components,
          definition_name: get_in(components, ["edl_definition", "name"]),
          lineage: OdgnEdl.entity_lineage(world, id)
        })
      end
    end)
  end

  @doc """
  One hop through declared References, ordered by Component name, property
  and holder ID. Supply the target ID for :incoming or the holder ID for
  :outgoing. Each property contributes its own Reference.
  """
  @spec references(OdgnEcs.t(), OdgnEcs.eid(), :incoming | :outgoing, keyword()) ::
          result([inspected_reference()])
  def references(world, id, direction, opts \\ []) do
    read(world, fn ->
      {offset, limit} = page(opts)

      unless is_integer(id) and id > 0 and id <= 9_007_199_254_740_991 do
        raise ArgumentError, "Invalid Reference Entity ID"
      end

      unless direction in [:incoming, :outgoing] do
        raise ArgumentError, "Invalid Reference direction"
      end

      columns =
        for {component, definition} <- OdgnEcs.definitions(world),
            %{type: :eid, name: property, on_delete: action} <- definition.columns do
          {component, property, action}
        end

      columns
      |> Enum.sort()
      |> reference_rows(world, id, direction, offset + limit)
      |> Stream.drop(offset)
      |> Enum.take(limit)
      |> Enum.map(fn {{component, property, action}, holder, target} ->
        %{
          component: component,
          property: property,
          on_delete: action,
          holder: identity(world, holder),
          target: identity(world, target)
        }
      end)
    end)
  end

  # Query only matching holder IDs and stop at the column that fills the page.
  defp reference_rows(columns, world, target, :incoming, count) do
    Stream.flat_map(columns, fn {component, property, _} = column ->
      world
      |> OdgnEcs.query(where: [{component, property, target}], limit: count)
      |> Stream.map(&{column, &1, target})
    end)
  end

  defp reference_rows(columns, world, holder, :outgoing, _count) do
    names = Enum.map(columns, &elem(&1, 0))

    for {^holder, values} <- OdgnEcs.select(world, names, eids: [holder]),
        {component, property, _} = column <- columns,
        target = get_in(values, [component, property]),
        do: {column, holder, target}
  end

  @doc """
  A page of the Store's net changes, leaving the next take intact.
  The lifetime identifies the original Entity for a removal and the resulting
  Entity for an addition or change.
  """
  @spec changes(OdgnEcs.t(), keyword()) :: result([inspected_change()])
  def changes(world, opts \\ []) do
    read(world, fn ->
      {offset, limit} = page(opts)

      case OdgnEcs.peek_changes(world, offset, limit) do
        {:ok, entries} ->
          for {{id, name, kind, data}, generation} <- entries do
            Map.merge(identity(world, id, generation), %{component: name, kind: kind, data: data})
          end

        :error ->
          throw({__MODULE__, :unavailable})
      end
    end)
  end

  @doc "Stored engine World time in milliseconds."
  @spec clocks(OdgnEcs.t()) :: result(%{engine_world_time_ms: integer()})
  def clocks(world) do
    read(world, fn -> %{engine_world_time_ms: world.backend.engine_world_time(world.state)} end)
  end

  @doc """
  System schedules in Host order. Supply the intervals and their time source
  (:engine for World milliseconds or :caller for direct Systems). The recorded
  time can come from arming. Unseen Systems keep both times nil.
  """
  @spec schedules(OdgnEcs.t(), [OdgnEcs.System.t()], :engine | :caller, keyword()) ::
          result([inspected_schedule()])
  def schedules(world, systems, time_source, opts \\ []) do
    read(world, fn ->
      {offset, limit} = page(opts)

      unless time_source in [:caller, :engine] do
        raise ArgumentError, "Invalid System time source"
      end

      times = OdgnEcs.system_runs(world)

      for %{name: name, every: every} <- Enum.slice(systems, offset, limit) do
        recorded = times[name]

        %{
          name: name,
          every: every,
          time_source: time_source,
          recorded_at: recorded,
          next_due: if(recorded, do: recorded + every)
        }
      end
    end)
  end

  @doc """
  Returns `{offset, limit}` for an inspection page, defaulting to `{0, 100}`.
  Raises `ArgumentError` unless both are non-negative integers whose sum is
  at most 9,007,199,254,740,991. Adapters call this after checking availability.
  """
  @spec page(keyword()) :: {non_neg_integer(), non_neg_integer()}
  def page(opts) do
    offset = Keyword.get(opts, :offset, 0)
    limit = Keyword.get(opts, :limit, 100)

    unless is_integer(offset) and offset >= 0 and is_integer(limit) and limit >= 0 and
             offset + limit <= 9_007_199_254_740_991 do
      raise ArgumentError, "Invalid inspection offset or limit"
    end

    {offset, limit}
  end

  defp read(world, fun) do
    with :ok <- check_ready(world), do: {:ok, fun.()}
  catch
    {__MODULE__, :unavailable} -> {:error, :unavailable}
  end

  @doc false
  def check_ready(world) do
    with :ok <- check_executors(world.executors) do
      cond do
        world.backend.in_transaction?(world.state) -> {:error, :busy}
        world.backend == Mnesia -> Mnesia.check_authority(world)
        true -> :ok
      end
    end
  end

  defp check_executors(table) do
    Enum.reduce_while(:ets.tab2list(table), :ok, fn {pid}, :ok ->
      if Process.alive?(pid) do
        {:halt, {:error, :busy}}
      else
        :ets.delete(table, pid)
        {:cont, :ok}
      end
    end)
  rescue
    ArgumentError -> {:error, :unavailable}
  end

  # The ETS table reference scopes the generation to this opening, including
  # Entities already present at open (all of which have generation zero).
  defp identity(world, id) do
    case OdgnEcs.entity_generation(world, id) do
      {:ok, generation} ->
        identity(world, id, generation)

      :error ->
        # The opener may exit during a page. Discard the whole result.
        throw({__MODULE__, :unavailable})
    end
  end

  @doc false
  def identity(world, id, generation) do
    token = :crypto.hash(:sha256, :erlang.term_to_binary({world.cache, id, generation}))
    %{id: id, lifetime: Base.url_encode64(token, padding: false)}
  end
end
