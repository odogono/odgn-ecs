defmodule OdgnEcs do
  @moduledoc """
  An entity-component store.

  A World is a plain struct over a storage backend's state: there is no
  process. Whoever holds it, such as Mua's World process (Hero World ADR 0015), is its
  only writer, and it decides where changes commit. Apart from `open/2`,
  nothing here starts or ends a transaction by itself: use `begin/1`,
  `savepoint/2`, `release/2`, `rollback_to/2`, `commit/1` and `rollback/1`.

  The functions here check every operation, then hand it to the World's
  backend (`OdgnEcs.Store`), which holds its state. `OdgnEcs.Memory` is the
  default when opening a World without a path; passing `backend: OdgnEcs.Mnesia`
  selects single-node or replicated Mnesia persistence; passing a path (including
  `":memory:"`) selects `OdgnEcs.SQLite`. Component and property names are
  strings.
  """

  alias OdgnEcs.{Component, Error, Format, Recording, Subscription}

  defstruct backend: nil,
            state: nil,
            components: %{},
            cache: nil,
            entity_ids: nil,
            edl_build: nil,
            executors: nil

  @type eid :: pos_integer()
  @type data :: %{String.t() => term()}
  @type t :: %__MODULE__{
          backend: module(),
          state: OdgnEcs.Store.state(),
          components: %{String.t() => Component.t()},
          entity_ids: :atomics.atomics_ref(),
          edl_build: %{hash: String.t(), anonymous: boolean()} | nil,
          executors: :ets.tid(),
          cache: :ets.tid() | nil
        }

  # -- Opening ----------------------------------------------------------------

  @doc """
  Opens a World.

  With no arguments (`open/0`) or an options keyword list (`open/1` with no
  path), opens a fresh private in-memory World backed by `OdgnEcs.Memory`
  unless `backend:` names another `OdgnEcs.Store` (such as `OdgnEcs.Mnesia`).
  Passing a `path` string (including `":memory:"`) selects `OdgnEcs.SQLite`
  unless `backend:` names another `OdgnEcs.Store`. If the requested backend is
  unavailable, opening fails with `:unavailable_backend` rather than falling
  back to memory.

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

      backend == OdgnEcs.Mnesia and Keyword.has_key?(opts, :exclusive) ->
        {:error,
         Error.new(
           :unavailable_backend,
           "SQLite option :exclusive requires a path (or \":memory:\")."
         )}

      backend == OdgnEcs.Mnesia and is_binary(target) ->
        {:error,
         Error.new(
           :unavailable_backend,
           "OdgnEcs.Mnesia does not accept a file path."
         )}

      true ->
        with {:ok, state} <- backend.open(target, Keyword.delete(opts, :backend)) do
          # Shared by copies of this open World, outside transaction snapshots.
          entity_ids = :atomics.new(1, [])
          :atomics.put(entity_ids, 1, backend.largest_entity_id(state))
          defs = backend.definitions(state)
          # Shared across copies of the same open World, including NorthTalk callbacks
          # running in Task processes that read definitions or roll back Segments.
          # If the opener process exits and ETS reaps the table, lookups fall back to
          # the backend so the World remains usable without leaking processes or tables.
          cache = :ets.new(:odgn_ecs_definitions, [:set, :public, read_concurrency: true])
          sync_cache(cache, defs)
          components = Map.new(defs, &{&1.name, &1})

          {:ok,
           %__MODULE__{
             backend: backend,
             state: state,
             components: components,
             cache: cache,
             entity_ids: entity_ids,
             executors: :ets.new(:odgn_ecs_executors, [:set, :public])
           }}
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

  @doc "Detaches recorders and subscriptions and closes the World. Changes not yet committed are lost."
  @spec close(t()) :: :ok
  def close(%__MODULE__{} = world) do
    Recording.boundary(world, :close)
    Subscription.boundary(world, :close)

    for table <- [world.cache, world.executors] do
      try do
        :ets.delete(table)
      rescue
        ArgumentError -> :ok
      end
    end

    world.backend.close(world.state)
  end

  # One entry per outermost call per process. A killed Task cannot run its
  # after clause, so inspection ignores and removes dead executors.
  @doc false
  def recovery_required?(%__MODULE__{cache: cache}) do
    :ets.member(cache, :reload_recovery_required)
  rescue
    ArgumentError -> false
  end

  @doc false
  def during_execution(%__MODULE__{executors: table} = world, fun) do
    if recovery_required?(world), do: exit({:engine_stopped, :recovery_required})
    outer? = enter_execution(table)

    try do
      fun.()
    after
      if outer?, do: leave_execution(table)
    end
  end

  # Losing the opener's tables disables inspection, never gameplay.
  defp enter_execution(table) do
    :ets.insert_new(table, {self()})
  rescue
    ArgumentError -> false
  end

  defp leave_execution(table) do
    :ets.delete(table, self())
  rescue
    ArgumentError -> :ok
  end

  @doc "The World's stable UUID."
  @spec world_id(t()) :: String.t()
  def world_id(%__MODULE__{backend: backend, state: state}), do: backend.world_id(state)

  # -- Host collections -------------------------------------------------------

  @collection_name ~r/^[a-z][a-z0-9_]*$/
  @max_safe_int 9_007_199_254_740_991
  @min_safe_int -9_007_199_254_740_991

  @doc """
  Declares a transactional Host collection with one key type (`:string` or
  `:int`). Redeclaring with the same key type is a no-op; redeclaring with
  a different key type returns `{:error, %OdgnEcs.Error{kind: :incompatible_change}}`.
  """
  @spec define_collection(t(), String.t(), OdgnEcs.Store.host_key_type()) ::
          :ok | {:error, Error.t()}
  def define_collection(%__MODULE__{backend: backend, state: state}, name, key_type) do
    cond do
      not is_binary(name) or not Regex.match?(@collection_name, name) ->
        {:error,
         Error.new(:invalid_value, "Collection name #{inspect(name)} is not an identifier.")}

      key_type not in [:string, :int] ->
        {:error,
         Error.new(
           :invalid_value,
           "Collection '#{name}' has unknown key type #{inspect(key_type)}."
         )}

      true ->
        case Map.get(backend.host_collections(state), name) do
          nil ->
            backend.host_define_collection(state, name, key_type)

          ^key_type ->
            :ok

          existing ->
            {:error,
             Error.new(
               :incompatible_change,
               "Collection '#{name}' is already declared with key type #{inspect(existing)}, not #{inspect(key_type)}."
             )}
        end
    end
  end

  @doc "Declared Host collections and their key types."
  @spec host_collections(t()) :: %{String.t() => OdgnEcs.Store.host_key_type()}
  def host_collections(%__MODULE__{backend: backend, state: state}),
    do: backend.host_collections(state)

  @doc """
  Reads `key` from Host collection `name`. Returns `{:ok, value}` when present
  (including `{:ok, nil}` for stored JSON `null`), `:not_found` when missing,
  or `{:error, error}` if the collection is undefined or the key is invalid.
  """
  @spec host_get(t(), String.t(), OdgnEcs.Store.host_key()) ::
          {:ok, term()} | :not_found | {:error, Error.t()}
  def host_get(%__MODULE__{backend: backend, state: state} = world, name, key) do
    with {:ok, key_type} <- require_collection(world, name),
         :ok <- check_host_key(name, key_type, key) do
      backend.host_get(state, name, key_type, key)
    end
  end

  @doc "Stores JSON-compatible `value` under `key` in Host collection `name`."
  @spec host_put(t(), String.t(), OdgnEcs.Store.host_key(), term()) :: :ok | {:error, Error.t()}
  def host_put(%__MODULE__{backend: backend, state: state} = world, name, key, value) do
    with {:ok, key_type} <- require_collection(world, name),
         :ok <- check_host_key(name, key_type, key),
         :ok <- check_json_value(value) do
      backend.host_put(state, name, key_type, key, value)
    end
  end

  @doc "Removes `key` from Host collection `name`, if present."
  @spec host_delete(t(), String.t(), OdgnEcs.Store.host_key()) :: :ok | {:error, Error.t()}
  def host_delete(%__MODULE__{backend: backend, state: state} = world, name, key) do
    with {:ok, key_type} <- require_collection(world, name),
         :ok <- check_host_key(name, key_type, key) do
      backend.host_delete(state, name, key_type, key)
    end
  end

  @doc "Scans entries in Host collection `name` in key order."
  @spec host_scan(t(), String.t(), [OdgnEcs.Store.host_scan_opt()]) ::
          {:ok, [{OdgnEcs.Store.host_key(), term()}]} | {:error, Error.t()}
  def host_scan(%__MODULE__{backend: backend, state: state} = world, name, opts \\ []) do
    with {:ok, key_type} <- require_collection(world, name),
         :ok <- check_scan_opts(name, key_type, opts) do
      {:ok, backend.host_scan(state, name, key_type, opts)}
    end
  end

  @doc "Number of entries in Host collection `name`."
  @spec host_count(t(), String.t()) :: {:ok, non_neg_integer()} | {:error, Error.t()}
  def host_count(%__MODULE__{backend: backend, state: state} = world, name) do
    with {:ok, key_type} <- require_collection(world, name) do
      {:ok, backend.host_count(state, name, key_type)}
    end
  end

  defp require_collection(%__MODULE__{backend: backend, state: state}, name) do
    case Map.get(backend.host_collections(state), name) do
      nil -> {:error, Error.new(:unknown_collection, "Host collection '#{name}' is not defined.")}
      key_type -> {:ok, key_type}
    end
  end

  defp check_host_key(name, :string, key) when is_binary(key) do
    if String.valid?(key) do
      :ok
    else
      {:error,
       Error.new(:invalid_value, "Collection '#{name}' expects a valid UTF-8 string key.")}
    end
  end

  defp check_host_key(name, :string, _key),
    do:
      {:error,
       Error.new(:invalid_value, "Collection '#{name}' expects a valid UTF-8 string key.")}

  defp check_host_key(_name, :int, key)
       when is_integer(key) and key >= @min_safe_int and key <= @max_safe_int,
       do: :ok

  defp check_host_key(name, :int, _key),
    do:
      {:error,
       Error.new(
         :invalid_value,
         "Collection '#{name}' expects a safe integer key in ±(2^53 - 1)."
       )}

  @doc false
  def validate_json_value(value), do: check_json_value(value)

  defp check_json_value(v) when is_nil(v) or is_boolean(v) or is_number(v),
    do: :ok

  defp check_json_value(v) when is_binary(v) do
    if String.valid?(v) do
      :ok
    else
      {:error, Error.new(:invalid_value, "Host collection string values must be valid UTF-8.")}
    end
  end

  defp check_json_value(list) when is_list(list) do
    Enum.reduce_while(list, :ok, fn item, :ok ->
      case check_json_value(item) do
        :ok -> {:cont, :ok}
        err -> {:halt, err}
      end
    end)
  end

  defp check_json_value(map) when is_map(map) and not is_struct(map) do
    Enum.reduce_while(map, :ok, fn {k, v}, :ok ->
      cond do
        not is_binary(k) or not String.valid?(k) ->
          {:halt,
           {:error,
            Error.new(:invalid_value, "Host collection map keys must be valid UTF-8 strings.")}}

        true ->
          case check_json_value(v) do
            :ok -> {:cont, :ok}
            err -> {:halt, err}
          end
      end
    end)
  end

  defp check_json_value(other),
    do:
      {:error,
       Error.new(
         :invalid_value,
         "Host collection values must be JSON-compatible (got #{inspect(other)})."
       )}

  defp check_scan_opts(name, key_type, opts) do
    Enum.reduce_while(opts, :ok, fn
      {bound, k}, :ok when bound in [:from, :to] ->
        case check_host_key(name, key_type, k) do
          :ok -> {:cont, :ok}
          err -> {:halt, err}
        end

      {:limit, n}, :ok when is_integer(n) and n >= 0 ->
        {:cont, :ok}

      {:limit, _}, :ok ->
        {:halt, {:error, Error.new(:invalid_value, "Scan limit must be a non-negative integer.")}}

      {:order, dir}, :ok when dir in [:asc, :desc] ->
        {:cont, :ok}

      {:order, _}, :ok ->
        {:halt, {:error, Error.new(:invalid_value, "Scan order must be :asc or :desc.")}}

      {opt, _}, :ok ->
        {:halt, {:error, Error.new(:invalid_value, "Unknown scan option #{inspect(opt)}.")}}
    end)
  end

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
        unless same?, do: Subscription.defined(world, name)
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
  @spec create(t()) :: {:ok, eid()} | {:error, Error.t()}
  def create(%__MODULE__{entity_ids: ids} = world) do
    last = :atomics.get(ids, 1)

    if last >= @max_safe_int do
      {:error, Error.new(:invalid_value, "Entity ID range exhausted.")}
    else
      eid = last + 1
      :ok = insert_entity(world, eid)
      {:ok, eid}
    end
  end

  @doc """
  Raises the open Store's automatic Entity ID allocation counter to at least
  `min_id` without creating an Entity or recording a Change set entry. Never
  lowers the counter and survives transaction and savepoint rollback.
  """
  @spec advance_entity_id_floor(t(), non_neg_integer()) :: :ok | {:error, Error.t()}
  def advance_entity_id_floor(%__MODULE__{entity_ids: ids}, min_id)
      when is_integer(min_id) and min_id >= 0 and min_id <= @max_safe_int do
    last = :atomics.get(ids, 1)
    if min_id > last, do: :atomics.put(ids, 1, min_id)
    :ok
  end

  def advance_entity_id_floor(%__MODULE__{}, min_id) do
    {:error,
     Error.new(
       :invalid_value,
       "Entity ID floor must be a non-negative safe integer, got #{inspect(min_id)}."
     )}
  end

  @doc false
  def restore_entity(world, eid), do: insert_entity(world, eid)

  defp insert_entity(
         %__MODULE__{backend: backend, state: state, cache: cache, entity_ids: ids} = world,
         eid
       ) do
    :ok = backend.insert_entity(state, eid)
    last = :atomics.get(ids, 1)
    if eid > last, do: :atomics.put(ids, 1, eid)
    bump_generation(cache, eid, last)
    notify_entities(cache, {:created, eid})
    Subscription.created(world, eid)
  end

  @doc false
  @spec entity_generation(t(), eid()) :: {:ok, non_neg_integer()} | :error
  def entity_generation(%__MODULE__{cache: nil}, _eid), do: :error

  def entity_generation(%__MODULE__{cache: cache}, eid) do
    {:ok, current_generation(cache, eid)}
  rescue
    ArgumentError -> :error
  end

  defp current_generation(cache, eid), do: :ets.lookup_element(cache, {:gen, eid}, 2, 0)

  @doc """
  Deletes an entity and its components. Entities holding a `:cascade`
  Reference to it are deleted too, and `:nullify` References to it are
  emptied. A `:restrict` Reference to it, the default, refuses the delete
  with a `:referenced` error and changes nothing.
  """
  @spec delete(t(), eid()) :: :ok | {:error, Error.t()}
  def delete(%__MODULE__{backend: backend, state: state} = world, eid) do
    batches = Recording.prepare(world, {:delete, eid})
    sub_batches = Subscription.prepare(world, {:delete, eid})

    case backend.delete(state, eid) do
      {:error, %Error{kind: :referenced}} ->
        {:error,
         Error.new(:referenced, "Entity #{eid} can't be deleted: #{referrers(world, eid)}.")}

      :ok ->
        Recording.complete(world, batches)
        Subscription.complete(world, sub_batches)
        notify_entities(world.cache, :deleted)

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
  def put(%__MODULE__{} = world, eid, name, data) do
    with {:ok, c} <- fetch_component(world, name),
         {:ok, values} <- Component.check(c, data) do
      write_rows(world, c, [{eid, values}])
    end
  end

  @doc """
  Gives each `{eid, data}` in `rows` the component `name`, as `put/4` does.
  All or nothing: if one row fails, none is written, and the error names
  that row as `put/4`'s would.
  """
  @spec put_many(t(), String.t(), [{eid(), data()}]) :: :ok | {:error, Error.t()}
  def put_many(%__MODULE__{} = world, name, rows) do
    with {:ok, c} <- fetch_component(world, name),
         {:ok, checked} <- check_rows(c, rows) do
      write_rows(world, c, checked)
    end
  end

  defp write_rows(world, c, rows) do
    batches = Recording.prepare(world, {:write, c, rows})
    sub_batches = Subscription.prepare(world, {:write, c, rows})

    with :ok <- world.backend.write(world.state, c, rows) do
      Recording.complete(world, batches)
      Subscription.complete(world, sub_batches)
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
    with {:ok, c} <- fetch_component(world, name),
         batches = Recording.prepare(world, {:remove, eid, name}),
         sub_batches = Subscription.prepare(world, {:remove, eid, name}),
         :ok <- backend.remove(state, c, eid) do
      Recording.complete(world, batches)
      Subscription.complete(world, sub_batches)
    end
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
      its component. Values of different kinds, such as `1`, `true` and
      `"1"`, are unequal and have no order.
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

  @doc """
  Subscribes to committed results of a query and optional projected Components
  (`:select`), returning `{:ok, subscription, items}` or `{:error, reason}`.
  See `OdgnEcs.Subscription`.
  """
  @spec subscribe(t(), keyword()) :: Subscription.subscribe_result()
  defdelegate subscribe(world, opts \\ []), to: Subscription

  # The query a backend runs (`t:OdgnEcs.Store.query/0`), or `nil` when a
  # component it requires isn't defined, so nothing can match. Raises
  # `ArgumentError` for a malformed option.
  @doc false
  def normalise_query(world, opts) do
    where = opts |> Keyword.get(:where, []) |> Enum.map(&condition/1)
    order_by = opts |> Keyword.get(:order_by, []) |> List.wrap() |> Enum.map(&order/1)
    with_names = Keyword.get(opts, :with, [])
    required = Enum.uniq(with_names ++ Enum.map(where, &elem(&1, 0)))

    if Enum.any?(required, &is_nil(component(world, &1))) do
      nil
    else
      where =
        for {name, prop, op, value} <- where do
          col = fetch_column!(world, name, prop)

          if op == :in and not is_list(value),
            do: raise(ArgumentError, "Bad value for :in: #{inspect(value)}")

          {name, prop, op, condition_value(col, value)}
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

  # A value for a JSON property as it would read back once stored, so
  # backends compare like with like
  defp condition_value(%{type: t}, value) when t in [:json, :array] do
    value |> JSON.encode!() |> JSON.decode!()
  rescue
    _ -> reraise ArgumentError, "Not a JSON value: #{inspect(value)}", __STACKTRACE__
  end

  defp condition_value(_col, value), do: value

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
  def take_changes(world) do
    for note <- take_change_notes(world), entry = change_entry(world, note), do: entry
  end

  defp take_change_notes(%__MODULE__{backend: backend, state: state, cache: cache}) do
    notes = backend.take_changes(state)
    clear_change_generations(cache)
    notes
  end

  @doc false
  @spec peek_changes(t(), non_neg_integer(), non_neg_integer()) ::
          {:ok, [{change(), non_neg_integer()}]} | :error
  def peek_changes(
        %__MODULE__{backend: backend, state: state, cache: cache} = world,
        offset,
        limit
      ) do
    backend.peek_changes(state)
    |> Stream.map(&change_entry(world, &1))
    |> Stream.reject(&is_nil/1)
    |> Stream.drop(offset)
    |> Enum.take(limit)
    |> with_change_generations(cache)
  end

  defp with_change_generations(entries, cache) do
    original = :ets.lookup_element(cache, :change_generations, 2, %{})

    changes =
      for {eid, _, kind, _} = entry <- entries do
        generation =
          case {kind, original} do
            {:removed, %{^eid => previous}} -> previous
            _ -> current_generation(cache, eid)
          end

        {entry, generation}
      end

    {:ok, changes}
  rescue
    # The opener exited while the page was being read.
    ArgumentError -> :error
  end

  defp change_entry(world, {eid, name, existed}) do
    case get(world, eid, name) do
      nil when not existed -> nil
      nil -> {eid, name, :removed, nil}
      data -> {eid, name, if(existed, do: :changed, else: :added), data}
    end
  end

  @doc "Starts a new change set without reading the components touched so far."
  @spec discard_changes(t()) :: :ok
  def discard_changes(world) do
    take_change_notes(world)
    :ok
  end

  # -- Transactions -----------------------------------------------------------

  # A nil changes field means this frame has not touched the Change set
  # baseline. An empty map is a saved baseline that rollback must restore.
  @empty_generations %{entities: %{}, changes: nil}

  @doc """
  Starts a transaction. With a transaction or savepoint already open, it
  returns an `:invalid_transaction` error. Nest with `savepoint/2`.
  """
  def begin(world), do: begin_transaction(world, :transaction)

  @doc false
  def begin_replacement(world), do: begin_transaction(world, :replacement)

  defp begin_transaction(%__MODULE__{backend: backend, state: state, cache: cache} = world, kind) do
    with :ok <- check_idle(world), :ok <- backend.begin(state) do
      push_gen_frame(cache, {:tx, @empty_generations})
      Recording.boundary(world, {:open, kind})
      Subscription.boundary(world, {:open, kind})
      :ok
    end
  end

  # Refuse misuse before the backend sees it (spec/store.md#transactions).
  defp check_idle(%__MODULE__{backend: backend, state: state}) do
    if backend.in_transaction?(state) do
      {:error,
       Error.new(
         :invalid_transaction,
         "A transaction or savepoint is already open. Nest with a savepoint."
       )}
    else
      :ok
    end
  end

  defp check_open(%__MODULE__{backend: backend, state: state}) do
    if backend.in_transaction?(state),
      do: :ok,
      else: {:error, Error.new(:invalid_transaction, "No transaction is open.")}
  end

  defp check_savepoint(%__MODULE__{cache: cache} = world, name) do
    with :ok <- check_open(world) do
      # If the opener exited, its names are gone and only the backend knows.
      if cache == nil or :ets.info(cache) == :undefined or
           Enum.any?(get_gen_stack(cache), &match?({:savepoint, ^name, _}, &1)),
         do: :ok,
         else: {:error, Error.new(:invalid_transaction, "No savepoint named '#{name}' is open.")}
    end
  end

  @doc "Commits the transaction."
  def commit(%__MODULE__{} = world) do
    with :ok <- check_open(world), do: do_commit(world)
  catch
    kind, reason ->
      Recording.boundary(world, :unconfirmed)
      Subscription.boundary(world, :unconfirmed)
      :erlang.raise(kind, reason, __STACKTRACE__)
  end

  defp do_commit(%__MODULE__{backend: backend, state: state, cache: cache} = world) do
    case backend.commit(state) do
      :ok ->
        Recording.boundary(world, {:commit, :transaction})
        Subscription.boundary(world, {:commit, :transaction})
        commit_gen_frame(cache)
        notify_entities(cache, :commit)
        :ok

      {:error, _} = err ->
        active = backend.in_transaction?(state)
        Recording.boundary(world, {:unconfirmed, active})
        Subscription.boundary(world, {:unconfirmed, active})

        unless active do
          rollback_gen_frame(cache)
          notify_entities(cache, :rollback)
          refresh_definitions(world)
        end

        err
    end
  end

  @doc "Rolls back the transaction."
  def rollback(%__MODULE__{backend: backend, state: state, cache: cache} = world) do
    with :ok <- check_open(world), :ok <- backend.rollback(state) do
      Recording.boundary(world, {:rollback, :transaction})
      Subscription.boundary(world, {:rollback, :transaction})
      rollback_gen_frame(cache)
      notify_entities(cache, :rollback)
      refresh_definitions(world)
    end
  end

  @doc """
  Opens a savepoint. Outside a transaction, a savepoint starts one, and
  releasing it commits.
  """
  def savepoint(%__MODULE__{backend: backend, state: state, cache: cache} = world, name) do
    with :ok <- backend.savepoint(state, name) do
      push_gen_frame(cache, {:savepoint, name, @empty_generations})
      Recording.boundary(world, {:open, {:savepoint, name}})
      Subscription.boundary(world, {:open, {:savepoint, name}})
      :ok
    end
  end

  @doc "Keeps the changes since the savepoint, and closes it."
  def release(%__MODULE__{} = world, name) do
    with :ok <- check_savepoint(world, name), do: do_release(world, name)
  catch
    kind, reason ->
      Recording.boundary(world, {:unconfirmed_release, name})
      Subscription.boundary(world, {:unconfirmed_release, name})
      :erlang.raise(kind, reason, __STACKTRACE__)
  end

  defp do_release(%__MODULE__{backend: backend, state: state, cache: cache} = world, name) do
    case backend.release(state, name) do
      :ok ->
        Recording.boundary(world, {:commit, {:savepoint, name}})
        Subscription.boundary(world, {:commit, {:savepoint, name}})
        release_gen_frame(cache, name)
        notify_entities(cache, :commit)
        :ok

      {:error, _} = err ->
        active = backend.in_transaction?(state)
        Recording.boundary(world, {:unconfirmed_release, name, active})
        Subscription.boundary(world, {:unconfirmed_release, name, active})

        unless active do
          # The backend ended the whole transaction, including outer savepoints.
          rollback_gen_frame(cache)
          notify_entities(cache, :rollback)
          refresh_definitions(world)
        end

        err
    end
  end

  @doc "Undoes the changes since the savepoint, and closes it."
  def rollback_to(%__MODULE__{backend: backend, state: state, cache: cache} = world, name) do
    with :ok <- check_savepoint(world, name), :ok <- backend.rollback_to(state, name) do
      Recording.boundary(world, {:rollback, {:savepoint, name}})
      Subscription.boundary(world, {:rollback, {:savepoint, name}})
      rollback_gen_to(cache, name)
      notify_entities(cache, :rollback)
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

  @doc false
  def on_entity_change(%__MODULE__{cache: cache}, owner, key, listener) do
    listeners = Enum.filter(entity_listeners(cache), fn {pid, _, _} -> Process.alive?(pid) end)
    :ets.insert(cache, {:entity_listeners, [{owner, key, listener} | listeners]})
    :ok
  rescue
    ArgumentError -> :ok
  end

  @doc false
  def remove_entity_listener(%__MODULE__{cache: cache}, key) do
    :ets.insert(cache, {:entity_listeners, List.keydelete(entity_listeners(cache), key, 1)})
    :ok
  rescue
    ArgumentError -> :ok
  end

  defp entity_listeners(cache) do
    :ets.lookup_element(cache, :entity_listeners, 2, [])
  rescue
    ArgumentError -> []
  end

  defp notify_entities(cache, event) do
    Enum.each(entity_listeners(cache), fn {owner, _key, listener} ->
      if Process.alive?(owner), do: listener.(event, get_gen_stack(cache) == [])
    end)

    :ok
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

  defp clear_change_generations(cache) do
    case :ets.lookup(cache, :change_generations) do
      [{_, saved}] ->
        save_change_generations(cache, saved)
        :ets.delete(cache, :change_generations)

      [] ->
        :ok
    end
  rescue
    ArgumentError -> :ok
  end

  defp update_gen_frame(cache, update) do
    case get_gen_stack(cache) do
      [{:tx, saved} | rest] ->
        put_gen_stack(cache, [{:tx, update.(saved)} | rest])

      [{:savepoint, name, saved} | rest] ->
        put_gen_stack(cache, [{:savepoint, name, update.(saved)} | rest])

      [] ->
        :ok
    end
  end

  defp save_change_generations(cache, original) do
    update_gen_frame(cache, fn saved -> %{saved | changes: saved.changes || original} end)
  end

  defp bump_generation(nil, _eid, _last_id), do: :ok

  defp bump_generation(cache, eid, last_id) do
    prev = current_generation(cache, eid)

    update_gen_frame(cache, fn saved ->
      %{saved | entities: Map.put_new(saved.entities, eid, prev)}
    end)

    # The allocation counter never decreases, even on rollback (ADR 0008).
    # Only IDs at or below it can replace an Entity with a pending removal.
    # Avoid copying the ETS map for fresh IDs during a bulk Restore.
    if eid <= last_id do
      original = :ets.lookup_element(cache, :change_generations, 2, %{})
      save_change_generations(cache, original)
      :ets.insert(cache, {:change_generations, Map.put_new(original, eid, prev)})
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
      _ -> put_gen_stack(cache, [])
    end
  end

  defp release_gen_frame(nil, _name), do: :ok

  defp release_gen_frame(cache, name) do
    case Enum.split_while(get_gen_stack(cache), &(!match?({:savepoint, ^name, _}, &1))) do
      {inner, [{:savepoint, ^name, saved} | rest]} ->
        # Process oldest first. The earliest saved generation wins.
        merged_saved =
          Enum.reduce(Enum.reverse(inner), saved, fn frame, older ->
            merge_generations(older, frame_saved(frame))
          end)

        new_rest =
          case rest do
            [{:tx, enc} | tail] ->
              [{:tx, merge_generations(enc, merged_saved)} | tail]

            [{:savepoint, n, enc} | tail] ->
              [{:savepoint, n, merge_generations(enc, merged_saved)} | tail]

            [] ->
              []
          end

        put_gen_stack(cache, new_rest)

      _ ->
        :ok
    end
  end

  defp merge_generations(older, newer) do
    %{
      entities: Map.merge(newer.entities, older.entities),
      changes: older.changes || newer.changes
    }
  end

  defp rollback_gen_frame(nil), do: :ok

  defp rollback_gen_frame(cache) do
    case Enum.split_while(get_gen_stack(cache), fn f -> elem(f, 0) != :tx end) do
      {inner, [{:tx, saved} | rest]} ->
        restore_gens(cache, inner ++ [{:tx, saved}])
        put_gen_stack(cache, rest)

      {frames, []} ->
        restore_gens(cache, frames)
        put_gen_stack(cache, [])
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
    for frame <- frames do
      saved = frame_saved(frame)

      case saved.changes do
        nil -> :ok
        changes when map_size(changes) == 0 -> :ets.delete(cache, :change_generations)
        changes -> :ets.insert(cache, {:change_generations, changes})
      end

      for {eid, prev} <- saved.entities do
        if prev == 0,
          do: :ets.delete(cache, {:gen, eid}),
          else: :ets.insert(cache, {{:gen, eid}, prev})

        notify_entities(cache, {:restored, eid, prev})
      end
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
  # The arming or run time of each System, for `OdgnEcs.System`
  def system_runs(%__MODULE__{backend: backend, state: state}), do: backend.system_runs(state)

  @doc false
  def record_system_run(%__MODULE__{backend: backend, state: state}, name, at),
    do: backend.record_system_run(state, name, at)

  # -- Transfer, Restore and Fork ---------------------------------------------

  @doc "Captures a consistent committed boundary snapshot of `world` (ADR 0004)."
  defdelegate snapshot(world, opts \\ []), to: OdgnEcs.Transfer

  @doc "Restores a World from `snapshot` into an empty destination, preserving World ID."
  defdelegate restore(snapshot, destination \\ nil, opts), to: OdgnEcs.Transfer

  @doc "Creates an isolated Fork of a World from `snapshot` with a new World ID."
  defdelegate fork(snapshot, destination \\ nil, opts \\ []), to: OdgnEcs.Transfer

  # -- Helpers ----------------------------------------------------------------

  defp fetch_component(world, name) do
    case component(world, name) do
      nil -> {:error, Error.new(:unknown_component, "No component '#{name}' is defined.")}
      c -> {:ok, c}
    end
  end
end
