defmodule OdgnEcs do
  @moduledoc """
  An entity-component store.

  A World is a plain struct over a storage backend's state: there is no
  process. Whoever holds it, such as Mua's World process (ADR 0015), is its
  only writer, and it decides where changes commit. Apart from `open/2`,
  nothing here starts or ends a transaction by itself: use `begin/1`,
  `savepoint/2`, `release/2`, `rollback_to/2`, `commit/1` and `rollback/1`.

  The functions here check every operation, then hand it to the World's
  backend (`OdgnEcs.Store`), which holds its state. `OdgnEcs.Memory` is the
  default when opening a World without a path; passing a path (including
  `":memory:"`) selects `OdgnEcs.SQLite`. Component and property names are
  strings.
  """

  alias OdgnEcs.{Component, Error, Format}

  defstruct backend: nil, state: nil, components: %{}, cache: nil

  @type eid :: pos_integer()
  @type data :: %{String.t() => term()}
  @type t :: %__MODULE__{
          backend: module(),
          state: OdgnEcs.Store.state(),
          components: %{String.t() => Component.t()},
          cache: :ets.tid() | nil
        }

  # -- Opening ----------------------------------------------------------------

  @doc """
  Opens a World.

  With no arguments (`open/0`) or an options keyword list (`open/1` with no
  path), opens a fresh private in-memory World backed by `OdgnEcs.Memory`
  unless `backend:` names another `OdgnEcs.Store`. Passing a `path` string
  (including `":memory:"`) selects `OdgnEcs.SQLite` unless `backend:` names
  another `OdgnEcs.Store`. If the requested backend is unavailable, opening
  fails with `:unavailable_backend` rather than falling back to memory.

  On SQLite, a file from a newer storage format is refused with a
  `:newer_format` error before anything is written to it. Otherwise the
  World's tables are made, its definitions read and the file marked with the
  current format in one transaction, so a failed open leaves the file as it
  was. Only then is the journal mode set. `storage_format/1` reads a file's
  format without opening it.

  With `exclusive: true`, SQLite's connection keeps its lock once it has
  written, until it closes, so no other process can write the World
  meanwhile, as a World process needs while it runs.
  """
  @spec open() :: {:ok, t()} | {:error, Error.t()}
  def open, do: open(nil, [])

  @spec open(String.t() | keyword() | nil) :: {:ok, t()} | {:error, Error.t()}
  def open(opts) when is_list(opts), do: open(nil, opts)
  def open(target), do: open(target, [])

  @spec open(String.t() | nil, keyword()) :: {:ok, t()} | {:error, Error.t()}
  def open(target, opts) when is_list(opts) do
    default_backend = if is_binary(target), do: OdgnEcs.SQLite, else: OdgnEcs.Memory
    backend = Keyword.get(opts, :backend, default_backend)

    cond do
      not is_atom(backend) or not Code.ensure_loaded?(backend) or
          not function_exported?(backend, :open, 2) ->
        {:error,
         Error.new(
           :unavailable_backend,
           "Storage backend #{inspect(backend)} is not available."
         )}

      backend == OdgnEcs.SQLite and not is_binary(target) ->
        {:error,
         Error.new(
           :unavailable_backend,
           "OdgnEcs.SQLite requires a path (or \":memory:\")."
         )}

      backend == OdgnEcs.Memory and Keyword.has_key?(opts, :exclusive) ->
        {:error,
         Error.new(
           :unavailable_backend,
           "SQLite option :exclusive requires a path (or \":memory:\")."
         )}

      backend == OdgnEcs.Memory and is_binary(target) ->
        {:error,
         Error.new(
           :unavailable_backend,
           "OdgnEcs.Memory does not accept a file path."
         )}

      true ->
        with {:ok, state} <- backend.open(target, Keyword.delete(opts, :backend)) do
          defs = backend.definitions(state)
          # Shared across copies of the same open World, including NorthTalk callbacks
          # running in Task processes that read definitions or roll back Segments.
          # If the opener process exits and ETS reaps the table, lookups fall back to
          # the backend so the World remains usable without leaking processes or tables.
          cache = :ets.new(:odgn_ecs_definitions, [:set, :public, read_concurrency: true])
          sync_cache(cache, defs)
          components = Map.new(defs, &{&1.name, &1})
          {:ok, %__MODULE__{backend: backend, state: state, components: components, cache: cache}}
        end
    end
  end

  @doc """
  Reads the storage format of the World file at `path` without writing to
  it: whether opening it would make a new World, mark or upgrade it, or
  refuse it. See `OdgnEcs.Format`.
  """
  @spec storage_format(String.t()) :: {:ok, Format.t()} | {:error, Error.t()}
  defdelegate storage_format(path), to: Format, as: :read

  @doc "Closes the World. Changes not yet committed are lost."
  @spec close(t()) :: :ok
  def close(%__MODULE__{backend: backend, state: state, cache: cache}) do
    if cache do
      try do
        :ets.delete(cache)
      rescue
        ArgumentError -> :ok
      end
    end

    backend.close(state)
  end

  @doc "The World's stable UUID."
  @spec world_id(t()) :: String.t()
  def world_id(%__MODULE__{backend: backend, state: state}), do: backend.world_id(state)

  # -- Components -------------------------------------------------------------

  @doc """
  Defines a component. Defining one the World already has is fine if the
  definition is the same. If it differs, compatible changes are made in
  place, and any other is an `:incompatible_change` error (see
  `OdgnEcs.Component.changes/2`).
  """
  @spec define(t(), Component.t()) :: {:ok, t()} | {:error, Error.t()}
  def define(
        %__MODULE__{backend: backend, state: state, cache: cache} = world,
        %Component{name: name} = c
      ) do
    with :ok <- Component.validate(c) do
      # A definition another copy of this World struct stored is read back
      previous = component(world, name) || backend.definition(state, name)

      same? = previous != nil and Component.to_json(previous) == Component.to_json(c)

      with {:ok, changes} <- changes(previous, c, same?),
           :ok <- check_defaults(c, changes),
           :ok <- backend.define(state, previous, c, changes) do
        held = if same?, do: previous, else: c
        put_cache(cache, name, held)
        {:ok, %{world | components: Map.put(definitions(world), name, held)}}
      end
    end
  end

  # A default that fills existing components must be a value of its column,
  # checked before any backend writes it
  defp check_defaults(c, changes) do
    Enum.find_value(changes, :ok, fn
      {kind, col} when kind in [:add, :fill] ->
        case Component.default_value(c, col) do
          {:error, _} = error -> error
          _ -> nil
        end

      _ ->
        nil
    end)
  end

  defp changes(nil, _c, _same?), do: {:ok, []}
  defp changes(_previous, _c, true), do: {:ok, []}

  defp changes(previous, c, false) do
    case Component.changes(previous, c) do
      {:ok, changes} -> {:ok, changes}
      {:error, reason} -> {:error, Error.new(:incompatible_change, reason)}
    end
  end

  @doc """
  The component definition called `name`, or `nil`.

  Reads the open World's current definitions (shared across copies of the same
  open World, including after a `rollback/1` or `rollback_to/2`).
  """
  @spec component(t(), String.t()) :: Component.t() | nil
  def component(%__MODULE__{cache: nil, components: components}, name),
    do: Map.get(components, name)

  def component(%__MODULE__{backend: backend, state: state, cache: cache}, name) do
    case :ets.lookup(cache, name) do
      [{^name, c}] -> c
      [] -> nil
    end
  rescue
    ArgumentError -> backend.definition(state, name)
  end

  @doc """
  The component definitions the World currently holds, by name.

  Unlike `world.components`, which is a compatibility snapshot from when the
  struct was produced, `definitions/1` reflects subsequent `define/2` and
  rollback calls on any copy of the same open World.
  """
  @spec definitions(t()) :: %{String.t() => Component.t()}
  def definitions(%__MODULE__{cache: nil, components: components}), do: components

  def definitions(%__MODULE__{backend: backend, state: state, cache: cache}) do
    for {name, c} <- :ets.tab2list(cache), is_binary(name), into: %{}, do: {name, c}
  rescue
    ArgumentError -> Map.new(backend.definitions(state), &{&1.name, &1})
  end

  # -- Entities ---------------------------------------------------------------

  @doc "Makes an entity with no components."
  @spec create(t()) :: {:ok, eid()}
  def create(%__MODULE__{backend: backend, state: state, cache: cache}) do
    with {:ok, eid} <- backend.create(state) do
      bump_generation(cache, eid)
      {:ok, eid}
    end
  end

  @doc false
  @spec entity_generation(t(), eid()) :: {:ok, non_neg_integer()} | :error
  def entity_generation(%__MODULE__{cache: nil}, _eid), do: :error

  def entity_generation(%__MODULE__{cache: cache}, eid) do
    case :ets.lookup(cache, {:gen, eid}) do
      [{{:gen, ^eid}, g}] -> {:ok, g}
      [] -> {:ok, 0}
    end
  rescue
    ArgumentError -> :error
  end

  @doc """
  Deletes an entity and its components. Entities holding a `:cascade`
  Reference to it are deleted too, and `:nullify` References to it are
  emptied. A `:restrict` Reference to it, the default, refuses the delete
  with a `:referenced` error and changes nothing.
  """
  @spec delete(t(), eid()) :: :ok | {:error, Error.t()}
  def delete(%__MODULE__{backend: backend, state: state} = world, eid) do
    case backend.delete(state, eid) do
      {:error, %Error{kind: :referenced}} ->
        {:error,
         Error.new(:referenced, "Entity #{eid} can't be deleted: #{referrers(world, eid)}.")}

      result ->
        result
    end
  end

  # What holds a `:restrict` Reference to an entity, for an error message
  defp referrers(world, eid) do
    for {name, c} <- definitions(world),
        %{type: :eid, on_delete: :restrict} = col <- c.columns,
        holders = query(world, where: [{name, col.name, eid}]),
        holders != [] do
      "#{name}.#{col.name} of #{Enum.map_join(holders, ", ", &to_string/1)} refers to it"
    end
    |> Enum.join("; ")
  end

  @doc "Whether the entity exists."
  @spec exists?(t(), eid()) :: boolean()
  def exists?(%__MODULE__{backend: backend, state: state}, eid), do: backend.exists?(state, eid)

  @doc "Every entity in the World, in ascending id order."
  @spec entities(t()) :: [eid()]
  def entities(%__MODULE__{backend: backend, state: state}), do: backend.entities(state)

  @doc """
  Gives an entity a component, replacing it whole if it has it already.
  Properties missing from `data` take their defaults.
  """
  @spec put(t(), eid(), String.t(), data()) :: :ok | {:error, Error.t()}
  def put(%__MODULE__{backend: backend, state: state} = world, eid, name, data) do
    with {:ok, c} <- fetch_component(world, name),
         {:ok, values} <- Component.check(c, data) do
      backend.write(state, c, [{eid, values}])
    end
  end

  @doc """
  Gives each `{eid, data}` in `rows` the component `name`, as `put/4` does.
  All or nothing: if one row fails, none is written, and the error names
  that row as `put/4`'s would.
  """
  @spec put_many(t(), String.t(), [{eid(), data()}]) :: :ok | {:error, Error.t()}
  def put_many(%__MODULE__{backend: backend, state: state} = world, name, rows) do
    with {:ok, c} <- fetch_component(world, name),
         {:ok, checked} <- check_rows(c, rows) do
      backend.write(state, c, checked)
    end
  end

  defp check_rows(c, rows) do
    Enum.reduce_while(rows, {:ok, []}, fn {eid, data}, {:ok, acc} ->
      case Component.check(c, data) do
        {:ok, values} -> {:cont, {:ok, [{eid, values} | acc]}}
        error -> {:halt, error}
      end
    end)
    |> case do
      {:ok, acc} -> {:ok, Enum.reverse(acc)}
      error -> error
    end
  end

  @doc "Takes a component from an entity."
  @spec remove(t(), eid(), String.t()) :: :ok | {:error, Error.t()}
  def remove(%__MODULE__{backend: backend, state: state} = world, eid, name) do
    with {:ok, c} <- fetch_component(world, name), do: backend.remove(state, c, eid)
  end

  @doc "An entity's component, or `nil` if it has none by that name."
  @spec get(t(), eid(), String.t()) :: data() | nil
  def get(%__MODULE__{} = world, eid, name) do
    case component(world, name) do
      nil ->
        nil

      _ ->
        case select(world, [name], eids: [eid]) do
          [{^eid, %{^name => data}}] -> data
          _ -> nil
        end
    end
  end

  @doc "Every component an entity has, by name."
  @spec components(t(), eid()) :: %{String.t() => data()}
  def components(%__MODULE__{} = world, eid) do
    case select(world, Map.keys(definitions(world)), eids: [eid]) do
      [{^eid, data}] -> data
      [] -> %{}
    end
  end

  # -- Queries ----------------------------------------------------------------

  @ops [:==, :!=, :<, :<=, :>, :>=, :in]

  @doc """
  The entities that match every option, in id order unless `:order_by` says
  otherwise. With no options, every entity.

    * `:with` - components every result has.
    * `:where` - conditions that all hold. `{component, property, value}`
      tests equality, and a `nil` value matches a missing one.
      `{component, property, op, value}` takes an `op` from `:==`, `:!=`,
      `:<`, `:<=`, `:>`, `:>=` and `:in` (with a list). A condition implies
      its component.
    * `:eids` - only these entities.
    * `:order_by` - `{component, property}` or `{component, property, :desc}`,
      or a list of them. Entity id breaks ties.
    * `:limit` - at most this many.

  A malformed option, such as an unknown property, raises `ArgumentError`.
  """
  @spec query(t(), keyword()) :: [eid()]
  def query(%__MODULE__{backend: backend, state: state} = world, opts \\ []) do
    case normalise_query(world, opts) do
      nil -> []
      query -> state |> backend.select(query, []) |> Enum.map(&elem(&1, 0))
    end
  end

  @doc """
  The entities `query/2` finds for `opts`, each with its data for the
  components in `names` that it has: `[{eid, %{name => data}}]`.
  """
  @spec select(t(), [String.t()], keyword()) :: [{eid(), %{String.t() => data()}}]
  def select(%__MODULE__{backend: backend, state: state} = world, names, opts \\ []) do
    selected = names |> Enum.uniq() |> Enum.map(&component(world, &1)) |> Enum.reject(&is_nil/1)

    case normalise_query(world, opts) do
      nil -> []
      query -> backend.select(state, query, selected)
    end
  end

  # The query a backend runs (`t:OdgnEcs.Store.query/0`), or `nil` when a
  # component it requires isn't defined, so nothing can match. Raises
  # `ArgumentError` for a malformed option.
  defp normalise_query(world, opts) do
    where = opts |> Keyword.get(:where, []) |> Enum.map(&condition/1)
    order_by = opts |> Keyword.get(:order_by, []) |> List.wrap() |> Enum.map(&order/1)
    with_names = Keyword.get(opts, :with, [])
    required = Enum.uniq(with_names ++ Enum.map(where, &elem(&1, 0)))

    if Enum.any?(required, &is_nil(component(world, &1))) do
      nil
    else
      for {name, prop, op, value} <- where do
        fetch_column!(world, name, prop)

        if op == :in and not is_list(value),
          do: raise(ArgumentError, "Bad value for :in: #{inspect(value)}")
      end

      for {name, prop, _} <- order_by, do: fetch_column!(world, name, prop)

      limit =
        case Keyword.fetch(opts, :limit) do
          {:ok, n} when is_integer(n) and n >= 0 -> n
          {:ok, n} -> raise ArgumentError, "Bad query limit: #{inspect(n)}"
          :error -> nil
        end

      names = Enum.uniq(required ++ Enum.map(order_by, &elem(&1, 0)))

      %{
        with: required,
        where: where,
        eids: Keyword.get(opts, :eids),
        order_by: order_by,
        limit: limit,
        components: Map.new(names, &{&1, component(world, &1)})
      }
    end
  end

  defp condition({name, prop, value}), do: {name, prop, :==, value}
  defp condition({name, prop, op, value}) when op in @ops, do: {name, prop, op, value}

  defp condition(other),
    do: raise(ArgumentError, "Unknown query condition: #{inspect(other)}")

  defp order({name, prop}), do: {name, prop, :asc}
  defp order({name, prop, dir}) when dir in [:asc, :desc], do: {name, prop, dir}
  defp order(other), do: raise(ArgumentError, "Unknown query order: #{inspect(other)}")

  defp fetch_column!(world, name, prop) do
    case component(world, name) && Enum.find(component(world, name).columns, &(&1.name == prop)) do
      nil -> raise ArgumentError, "Component '#{name}' has no property '#{prop}'."
      col -> col
    end
  end

  # -- Change sets ------------------------------------------------------------

  @typedoc """
  A component that changed: `:added` and `:changed` carry its data now,
  `:removed` carries `nil`.
  """
  @type change :: {eid(), String.t(), :added | :changed | :removed, data() | nil}

  @doc """
  The components added, changed or removed since the change set was last
  taken, in entity then component order, and starts a new one. Taking it
  after a transaction commits gives that transaction's change set.

  Only the net change shows: a component added then removed is not there,
  and one put again with the same values is not changed. Changes rolled
  back, by `rollback/1` or `rollback_to/2`, are not there either. Removes
  made by deleting an entity, or by a `:cascade` Reference, are. The change
  set belongs to the open World, not its saved state, so it starts empty
  when the World opens.
  """
  @spec take_changes(t()) :: [change()]
  def take_changes(%__MODULE__{backend: backend, state: state} = world) do
    for {eid, name, existed} <- backend.take_changes(state),
        change = change(get(world, eid, name), existed),
        change != nil do
      {op, data} = change
      {eid, name, op, data}
    end
  end

  defp change(nil, false), do: nil
  defp change(nil, true), do: {:removed, nil}
  defp change(data, false), do: {:added, data}
  defp change(data, true), do: {:changed, data}

  @doc "Starts a new change set without reading the components touched so far."
  @spec discard_changes(t()) :: :ok
  def discard_changes(%__MODULE__{backend: backend, state: state}) do
    backend.take_changes(state)
    :ok
  end

  # -- Transactions -----------------------------------------------------------

  @doc "Starts a transaction."
  def begin(%__MODULE__{backend: backend, state: state, cache: cache}) do
    with :ok <- backend.begin(state) do
      push_gen_frame(cache, {:tx, %{}})
      :ok
    end
  end

  @doc "Commits the transaction."
  def commit(%__MODULE__{backend: backend, state: state, cache: cache}) do
    with :ok <- backend.commit(state) do
      commit_gen_frame(cache)
      :ok
    end
  end

  @doc "Rolls back the transaction."
  def rollback(%__MODULE__{backend: backend, state: state, cache: cache} = world) do
    with :ok <- backend.rollback(state) do
      rollback_gen_frame(cache)
      refresh_definitions(world)
    end
  end

  @doc """
  Opens a savepoint. Outside a transaction, a savepoint starts one, and
  releasing it commits.
  """
  def savepoint(%__MODULE__{backend: backend, state: state, cache: cache}, name) do
    with :ok <- backend.savepoint(state, name) do
      push_gen_frame(cache, {:savepoint, name, %{}})
      :ok
    end
  end

  @doc "Keeps the changes since the savepoint, and closes it."
  def release(%__MODULE__{backend: backend, state: state, cache: cache}, name) do
    with :ok <- backend.release(state, name) do
      release_gen_frame(cache, name)
      :ok
    end
  end

  @doc "Undoes the changes since the savepoint, and closes it."
  def rollback_to(%__MODULE__{backend: backend, state: state, cache: cache} = world, name) do
    with :ok <- backend.rollback_to(state, name) do
      rollback_gen_to(cache, name)
      refresh_definitions(world)
    end
  end

  defp refresh_definitions(%__MODULE__{cache: nil}), do: :ok

  defp refresh_definitions(%__MODULE__{backend: backend, state: state, cache: cache}) do
    sync_cache(cache, backend.definitions(state))
  end

  defp put_cache(nil, _name, _c), do: :ok

  defp put_cache(cache, name, c) do
    :ets.insert(cache, {name, c})
    :ok
  rescue
    ArgumentError -> :ok
  end

  # Updates surviving entries in one insert before deleting removed names, so
  # concurrent readers never observe an empty cache during a refresh.
  defp sync_cache(cache, defs) do
    entries = Enum.map(defs, &{&1.name, &1})
    keep = MapSet.new(defs, & &1.name)
    existing = for {name, _} <- :ets.tab2list(cache), is_binary(name), do: name

    if entries != [], do: :ets.insert(cache, entries)

    for name <- existing, not MapSet.member?(keep, name) do
      :ets.delete(cache, name)
    end

    :ok
  rescue
    ArgumentError -> :ok
  end

  defp get_gen_stack(cache) do
    case :ets.lookup(cache, :__gen_stack__) do
      [{:__gen_stack__, stack}] -> stack
      [] -> []
    end
  rescue
    ArgumentError -> []
  end

  defp put_gen_stack(cache, stack) do
    :ets.insert(cache, {:__gen_stack__, stack})
    :ok
  rescue
    ArgumentError -> :ok
  end

  defp bump_generation(nil, _eid), do: :ok

  defp bump_generation(cache, eid) do
    prev =
      case :ets.lookup(cache, {:gen, eid}) do
        [{{:gen, ^eid}, g}] -> g
        [] -> 0
      end

    case get_gen_stack(cache) do
      [{:tx, saved} | rest] ->
        put_gen_stack(cache, [{:tx, Map.put_new(saved, eid, prev)} | rest])

      [{:savepoint, name, saved} | rest] ->
        put_gen_stack(cache, [{:savepoint, name, Map.put_new(saved, eid, prev)} | rest])

      [] ->
        :ok
    end

    # Draw from a monotonic counter that survives rollback so a rolled-back
    # creation's token is never handed out to a later entity reusing `eid`.
    token = :ets.update_counter(cache, :__next_gen__, {2, 1}, {:__next_gen__, 0})
    :ets.insert(cache, {{:gen, eid}, token})
    :ok
  rescue
    ArgumentError -> :ok
  end

  defp push_gen_frame(nil, _frame), do: :ok
  defp push_gen_frame(cache, frame), do: put_gen_stack(cache, [frame | get_gen_stack(cache)])

  defp commit_gen_frame(nil), do: :ok

  defp commit_gen_frame(cache) do
    case Enum.split_while(get_gen_stack(cache), fn f -> elem(f, 0) != :tx end) do
      {_, [{:tx, _} | rest]} -> put_gen_stack(cache, rest)
      _ -> :ok
    end
  end

  defp release_gen_frame(nil, _name), do: :ok

  defp release_gen_frame(cache, name) do
    case Enum.split_while(get_gen_stack(cache), &(!match?({:savepoint, ^name, _}, &1))) do
      {inner, [{:savepoint, ^name, saved} | rest]} ->
        # Process oldest-to-newest (released savepoint `saved` first, then
        # inner frames oldest-to-newest) keeping the earliest saved value per eid.
        frames_oldest_first = [saved | Enum.reverse(Enum.map(inner, &frame_saved/1))]

        merged_saved =
          Enum.reduce(frames_oldest_first, %{}, fn m, acc ->
            Map.merge(m, acc)
          end)

        new_rest =
          case rest do
            [{:tx, enc} | tail] ->
              [{:tx, Map.merge(merged_saved, enc)} | tail]

            [{:savepoint, n, enc} | tail] ->
              [{:savepoint, n, Map.merge(merged_saved, enc)} | tail]

            [] ->
              []
          end

        put_gen_stack(cache, new_rest)

      _ ->
        :ok
    end
  end

  defp rollback_gen_frame(nil), do: :ok

  defp rollback_gen_frame(cache) do
    case Enum.split_while(get_gen_stack(cache), fn f -> elem(f, 0) != :tx end) do
      {inner, [{:tx, saved} | rest]} ->
        restore_gens(cache, inner ++ [{:tx, saved}])
        put_gen_stack(cache, rest)

      _ ->
        :ok
    end
  end

  defp rollback_gen_to(nil, _name), do: :ok

  defp rollback_gen_to(cache, name) do
    case Enum.split_while(get_gen_stack(cache), &(!match?({:savepoint, ^name, _}, &1))) do
      {inner, [{:savepoint, ^name, saved} | rest]} ->
        restore_gens(cache, inner ++ [{:savepoint, name, saved}])
        put_gen_stack(cache, rest)

      _ ->
        :ok
    end
  end

  defp frame_saved({:tx, saved}), do: saved
  defp frame_saved({:savepoint, _, saved}), do: saved

  defp restore_gens(cache, frames) do
    for frame <- frames, {eid, prev} <- frame_saved(frame) do
      if prev == 0,
        do: :ets.delete(cache, {:gen, eid}),
        else: :ets.insert(cache, {{:gen, eid}, prev})
    end

    :ok
  rescue
    ArgumentError -> :ok
  end

  @doc """
  Runs `fun` inside a savepoint: released if it returns `:ok` or `{:ok, _}`,
  rolled back otherwise, or if it raises.
  """
  def in_savepoint(%__MODULE__{} = world, name, fun) do
    :ok = savepoint(world, name)

    result =
      try do
        fun.()
      rescue
        e ->
          rollback_to(world, name)
          reraise e, __STACKTRACE__
      end

    case result do
      ok when ok == :ok or (is_tuple(ok) and elem(ok, 0) == :ok) ->
        :ok = release(world, name)
        result

      other ->
        :ok = rollback_to(world, name)
        other
    end
  end

  # -- Systems ----------------------------------------------------------------

  @doc false
  # When each System last ran, for `OdgnEcs.System`
  def system_runs(%__MODULE__{backend: backend, state: state}), do: backend.system_runs(state)

  @doc false
  def record_system_run(%__MODULE__{backend: backend, state: state}, name, at),
    do: backend.record_system_run(state, name, at)

  # -- Helpers ----------------------------------------------------------------

  defp fetch_component(world, name) do
    case component(world, name) do
      nil -> {:error, Error.new(:unknown_component, "No component '#{name}' is defined.")}
      c -> {:ok, c}
    end
  end
end
