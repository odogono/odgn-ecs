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
  @type result(value) :: {:ok, value} | {:error, :busy | :unavailable | Error.t()}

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

  defp page(opts) do
    offset = Keyword.get(opts, :offset, 0)
    limit = Keyword.get(opts, :limit, 100)

    unless is_integer(offset) and offset >= 0 and is_integer(limit) and limit >= 0 and
             offset + limit <= 9_007_199_254_740_991 do
      raise ArgumentError, "Invalid inspection offset or limit"
    end

    {offset, limit}
  end

  defp read(world, fun) do
    with :ok <- check_executors(world.executors) do
      cond do
        world.backend.in_transaction?(world.state) ->
          {:error, :busy}

        world.backend == Mnesia ->
          with :ok <- Mnesia.check_authority(world), do: {:ok, fun.()}

        true ->
          {:ok, fun.()}
      end
    end
  catch
    {__MODULE__, :unavailable} -> {:error, :unavailable}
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
        token = :crypto.hash(:sha256, :erlang.term_to_binary({world.cache, id, generation}))
        %{id: id, lifetime: Base.url_encode64(token, padding: false)}

      :error ->
        # The opener may exit during a page. Discard the whole result.
        throw({__MODULE__, :unavailable})
    end
  end
end
