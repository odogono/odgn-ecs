defmodule OdgnEcs.Mnesia do
  @moduledoc """
  A single-node Mnesia `OdgnEcs.Store` backend (ADR 0004, ADR 0005, ADR 0006,
  ADR 0007).

  The Host owns Mnesia configuration (`:dir`), schema creation
  (`:mnesia.create_schema/1`), startup (`:mnesia.start/0`) and shutdown
  (`:mnesia.stop/0`). `odgn_ecs` does not start Mnesia automatically, so
  ordinary memory opens remain independent of Mnesia.

  Each namespace uses one Mnesia `:set` table (default `:odgn_ecs_mnesia`,
  configurable via `table:`), defaulting to `storage: :disc_copies` with
  explicit `storage: :ram_copies` opt-in. An ETS-backed working copy stages
  reads, queries, Change sets and nested savepoints in memory, flushing only
  dirty granular records inside `:mnesia.transaction/1` on commit so Mnesia
  transaction retries never repeat Steps, Systems, Scripts or Host callbacks.
  """

  @behaviour OdgnEcs.Store
  @compile {:no_warn_undefined, :mnesia}

  alias OdgnEcs.{Component, Error, Format, Memory}
  alias OdgnEcs.Memory.Data
  alias OdgnEcs.Mnesia.WriterLock

  @default_table :odgn_ecs_mnesia
  @default_storage :disc_copies
  @default_timeout 5_000
  @format_version 1

  defstruct [:mem, :table, :storage, :owner, :sync_log]

  @type storage_type :: :disc_copies | :ram_copies
  @type sync_log_fn :: (-> :ok | {:error, term()})
  @type t :: %__MODULE__{
          mem: Memory.t(),
          table: atom(),
          storage: storage_type(),
          owner: pid(),
          sync_log: sync_log_fn()
        }

  # -- Host helpers -----------------------------------------------------------

  @doc """
  Ensures the Mnesia table for `OdgnEcs.Mnesia` exists and matches the
  requested storage type.

  Options:

    * `:table` - Mnesia table name atom (default `:odgn_ecs_mnesia`)
    * `:storage` - `:disc_copies` (default) or `:ram_copies`
    * `:timeout` - milliseconds for `:mnesia.wait_for_tables/2` (default `5_000`)

  Fails with `:unavailable_backend` if Mnesia is not running, and fails with
  `:mnesia` if `:disc_copies` is requested without a disk schema on the local
  node or if an existing table has a different storage type.
  """
  @spec ensure_tables(keyword()) :: :ok | {:error, Error.t()}
  def ensure_tables(opts \\ []) when is_list(opts) do
    with :ok <- require_mnesia_running(),
         :ok <- require_not_in_mnesia_transaction(),
         {:ok, table} <- validate_table(Keyword.get(opts, :table, @default_table)),
         {:ok, storage} <- validate_storage(Keyword.get(opts, :storage, @default_storage)),
         {:ok, timeout} <- validate_timeout(Keyword.get(opts, :timeout, @default_timeout)) do
      do_ensure_table(table, storage, timeout)
    end
  end

  @doc """
  Deletes all persisted Mnesia records for `world_id`.

  Refuses with `:mnesia` if a Writer currently holds `world_id` in the target
  table or if the target table has no local copy on `node()`. Options accept
  `:table` (default `:odgn_ecs_mnesia`) and `:timeout`.
  """
  @spec delete_world(String.t(), keyword()) :: :ok | {:error, Error.t()}
  def delete_world(world_id, opts \\ []) when is_list(opts) do
    with :ok <- require_mnesia_running(),
         :ok <- require_not_in_mnesia_transaction(),
         {:ok, normalized_id} <- Format.normalise_world_id(world_id),
         {:ok, table} <- validate_table(Keyword.get(opts, :table, @default_table)),
         {:ok, timeout} <- validate_timeout(Keyword.get(opts, :timeout, @default_timeout)),
         {:ok, lease} <- acquire_writer_lock(table, normalized_id, self()) do
      try do
        if table_exists?(table) do
          with :ok <- require_local_copy(table),
               :ok <- wait_for_table(table, timeout) do
            case :mnesia.transaction(fn ->
                   keys =
                     :mnesia.select(table, [
                       {{table, {normalized_id, :"$1"}, :_}, [], [:"$1"]}
                     ])

                   Enum.each(keys, fn subkey ->
                     :mnesia.delete({table, {normalized_id, subkey}})
                   end)

                   :ok
                 end) do
              {:atomic, :ok} ->
                if :mnesia.table_info(table, :storage_type) == :disc_copies do
                  maybe_sync_log(:disc_copies, &:mnesia.sync_log/0)
                else
                  :ok
                end

              {:aborted, reason} ->
                {:error, mnesia_error("delete_world", reason)}
            end
          end
        else
          :ok
        end
      after
        release_writer_lock(table, normalized_id, lease)
      end
    end
  end

  @doc """
  Returns `{:ok, true}` if `world_id` has persisted metadata in the Mnesia
  table, or `{:ok, false}` otherwise.
  """
  @spec world_exists?(String.t(), keyword()) :: {:ok, boolean()} | {:error, Error.t()}
  def world_exists?(world_id, opts \\ []) when is_list(opts) do
    with :ok <- require_mnesia_running(),
         {:ok, normalized_id} <- Format.normalise_world_id(world_id),
         {:ok, table} <- validate_table(Keyword.get(opts, :table, @default_table)),
         {:ok, timeout} <- validate_timeout(Keyword.get(opts, :timeout, @default_timeout)) do
      if table_exists?(table) do
        with :ok <- wait_for_table(table, timeout) do
          case :mnesia.transaction(fn ->
                 :mnesia.read({table, {normalized_id, :meta}}) != []
               end) do
            {:atomic, exists?} -> {:ok, exists?}
            {:aborted, reason} -> {:error, mnesia_error("world_exists?", reason)}
          end
        end
      else
        {:ok, false}
      end
    end
  end

  @doc """
  Lists persisted World IDs in the Mnesia table, sorted ascending.
  """
  @spec list_worlds(keyword()) :: {:ok, [String.t()]} | {:error, Error.t()}
  def list_worlds(opts \\ []) when is_list(opts) do
    with :ok <- require_mnesia_running(),
         {:ok, table} <- validate_table(Keyword.get(opts, :table, @default_table)),
         {:ok, timeout} <- validate_timeout(Keyword.get(opts, :timeout, @default_timeout)) do
      if table_exists?(table) do
        with :ok <- wait_for_table(table, timeout) do
          case :mnesia.transaction(fn ->
                 :mnesia.select(table, [{{table, {:"$1", :meta}, :_}, [], [:"$1"]}])
               end) do
            {:atomic, ids} -> {:ok, Enum.sort(ids)}
            {:aborted, reason} -> {:error, mnesia_error("list_worlds", reason)}
          end
        end
      else
        {:ok, []}
      end
    end
  end

  @doc """
  Returns the active persisted Writer generation of an open `OdgnEcs.Mnesia`
  World. Raises `ArgumentError` for a World on any other backend.
  """
  @spec writer_generation(OdgnEcs.t()) :: pos_integer()
  def writer_generation(%OdgnEcs{backend: __MODULE__, state: %__MODULE__{mem: mem}}) do
    get_meta!(mem.table, :generation)
  end

  def writer_generation(%OdgnEcs{backend: backend}) do
    raise ArgumentError, "The World is on #{inspect(backend)}, not OdgnEcs.Mnesia."
  end

  # -- Opening and closing ----------------------------------------------------

  @impl true
  def open(_target, opts) do
    with :ok <- require_mnesia_running(),
         :ok <- require_not_in_mnesia_transaction(),
         {:ok, world_id} <- resolve_world_id(Keyword.get(opts, :world_id)),
         {:ok, table} <- validate_table(Keyword.get(opts, :table, @default_table)),
         {:ok, storage} <- validate_storage(Keyword.get(opts, :storage, @default_storage)),
         {:ok, timeout} <- validate_timeout(Keyword.get(opts, :timeout, @default_timeout)),
         {:ok, sync_log} <- validate_sync_log(Keyword.get(opts, :sync_log, &:mnesia.sync_log/0)),
         :ok <- do_ensure_table(table, storage, timeout),
         {:ok, lease} <- acquire_writer_lock(table, world_id, self()) do
      case load_or_create_world(table, world_id) do
        {:ok, data, generation, fresh_empty?, next_timer_id, next_waiting_id} ->
          with :ok <- maybe_sync_log(storage, sync_log) do
            mem = Memory.open_with_data(data, next_timer_id, next_waiting_id)

            :ets.insert(mem.table, [
              {{:mnesia, :committed_world_id}, world_id},
              {{:mnesia, :lease}, lease},
              {{:mnesia, :generation}, generation},
              {{:mnesia, :fresh_empty}, fresh_empty?},
              {{:mnesia, :dirty}, MapSet.new()},
              {{:mnesia, :pending_generation}, nil},
              {{:mnesia, :tx_stack}, []},
              {{:mnesia, :invalidated}, nil},
              {{:mnesia, :closed}, false}
            ])

            {:ok,
             %__MODULE__{
               mem: mem,
               table: table,
               storage: storage,
               owner: self(),
               sync_log: sync_log
             }}
          else
            {:error, _} = err ->
              release_writer_lock(table, world_id, lease)
              err
          end

        {:error, _} = err ->
          release_writer_lock(table, world_id, lease)
          err
      end
    end
  end

  @impl true
  def close(%__MODULE__{mem: mem, table: table}) do
    lock_info =
      try do
        if get_meta!(mem.table, :closed) do
          nil
        else
          id = get_meta!(mem.table, :committed_world_id)
          lease = get_meta!(mem.table, :lease)
          put_meta!(mem.table, :closed, true)
          {id, lease}
        end
      rescue
        ArgumentError -> nil
      end

    case lock_info do
      {committed_id, lease} -> release_writer_lock(table, committed_id, lease)
      nil -> :ok
    end

    Memory.close(mem)
  end

  @impl true
  def world_id(%__MODULE__{mem: mem}), do: Memory.world_id(mem)

  @impl true
  def set_world_id(%__MODULE__{mem: mem} = mnesia, next_id) do
    with :ok <- require_valid_handle(mem.table) do
      before_data = Memory.snapshot_data(mem)

      with :ok <- Memory.set_world_id(mem, next_id) do
        maybe_autocommit(mnesia, before_data, :ok)
      end
    end
  end

  @impl true
  def set_writer_generation(%__MODULE__{mem: mem} = mnesia, generation) do
    with :ok <- require_valid_handle(mem.table) do
      if is_integer(generation) and generation >= 1 do
        before_data = Memory.snapshot_data(mem)
        put_meta!(mem.table, :pending_generation, generation)
        maybe_autocommit(mnesia, before_data, :ok)
      else
        {:error,
         Error.new(
           :authority_required,
           "Writer generation must be a positive integer, got #{inspect(generation)}."
         )}
      end
    end
  end

  @impl true
  def in_transaction?(%__MODULE__{mem: mem}), do: Memory.in_transaction?(mem)

  @impl true
  def present_state(%__MODULE__{mem: mem}), do: Memory.present_state(mem)

  # -- Components -------------------------------------------------------------

  @impl true
  def definitions(%__MODULE__{mem: mem}), do: Memory.definitions(mem)

  @impl true
  def definition(%__MODULE__{mem: mem}, name), do: Memory.definition(mem, name)

  @impl true
  def define(%__MODULE__{mem: mem} = mnesia, prev, %Component{name: name} = next, changes) do
    with :ok <- require_valid_handle(mem.table) do
      before_data = Memory.snapshot_data(mem)

      with :ok <- Memory.define(mem, prev, next, changes) do
        after_data = Memory.snapshot_data(mem)
        dirty_keys = [{:component_definition, name}]

        dirty_keys =
          if changes != [] do
            row_keys =
              after_data.tables
              |> Map.get(name, %{})
              |> Map.keys()
              |> Enum.map(&{:comp, name, &1})

            dirty_keys ++ row_keys
          else
            dirty_keys
          end

        mark_dirty(mem.table, dirty_keys)
        maybe_autocommit(mnesia, before_data, :ok)
      end
    end
  end

  # -- Entities ---------------------------------------------------------------

  @impl true
  def largest_entity_id(%__MODULE__{mem: mem}), do: Memory.largest_entity_id(mem)

  @impl true
  def insert_entity(%__MODULE__{mem: mem} = mnesia, eid) do
    require_valid_handle!(mem.table)
    before_data = Memory.snapshot_data(mem)
    :ok = Memory.insert_entity(mem, eid)
    after_data = Memory.snapshot_data(mem)

    dirty_keys = [{:ent, eid}]

    dirty_keys =
      if Map.has_key?(before_data.edl_entity_lineage, eid),
        do: [{:edl, :entity_lineage, eid} | dirty_keys],
        else: dirty_keys

    dirty_keys =
      if Map.has_key?(before_data.edl_values, eid),
        do: [{:edl, :values, eid} | dirty_keys],
        else: dirty_keys

    dirty_keys =
      if before_data.edl_entity_scripts !== after_data.edl_entity_scripts,
        do: [{:edl, :entity_scripts} | dirty_keys],
        else: dirty_keys

    mark_dirty(mem.table, dirty_keys)
    maybe_autocommit!(mnesia, before_data, :ok)
  end

  @impl true
  def exists?(%__MODULE__{mem: mem}, eid), do: Memory.exists?(mem, eid)

  @impl true
  def entities(%__MODULE__{mem: mem}), do: Memory.entities(mem)

  @impl true
  def delete(%__MODULE__{mem: mem} = mnesia, eid) do
    with :ok <- require_valid_handle(mem.table) do
      before_data = Memory.snapshot_data(mem)

      with :ok <- Memory.delete(mem, eid) do
        after_data = Memory.snapshot_data(mem)
        dirty_keys = dirty_keys_for_delete(before_data, after_data)

        if dirty_keys != [] do
          mark_dirty(mem.table, dirty_keys)
          maybe_autocommit(mnesia, before_data, :ok)
        else
          :ok
        end
      end
    end
  end

  # -- Writing and removing ---------------------------------------------------

  @impl true
  def write(%__MODULE__{mem: mem} = mnesia, %Component{name: name} = comp, rows) do
    with :ok <- require_valid_handle(mem.table) do
      before_data = Memory.snapshot_data(mem)

      with :ok <- Memory.write(mem, comp, rows) do
        if rows != [] do
          dirty_keys = Enum.map(rows, fn {eid, _values} -> {:comp, name, eid} end)
          mark_dirty(mem.table, dirty_keys)
          maybe_autocommit(mnesia, before_data, :ok)
        else
          :ok
        end
      end
    end
  end

  @impl true
  def remove(%__MODULE__{mem: mem} = mnesia, %Component{name: name} = comp, eid) do
    require_valid_handle!(mem.table)
    before_data = Memory.snapshot_data(mem)
    :ok = Memory.remove(mem, comp, eid)
    after_data = Memory.snapshot_data(mem)

    if before_data.tables !== after_data.tables do
      mark_dirty(mem.table, [{:comp, name, eid}])
      maybe_autocommit!(mnesia, before_data, :ok)
    else
      :ok
    end
  end

  # -- Querying and Change sets -----------------------------------------------

  @impl true
  def select(%__MODULE__{mem: mem}, query, selected), do: Memory.select(mem, query, selected)

  # Change sets are temporary and never persisted (spec/store.md).
  @impl true
  def take_changes(%__MODULE__{mem: mem}), do: Memory.take_changes(mem)

  # -- Transactions -----------------------------------------------------------

  @impl true
  def begin(%__MODULE__{mem: mem}) do
    with :ok <- require_valid_handle(mem.table) do
      push_tx_frame(mem.table, :tx, nil)
      Memory.begin(mem)
    end
  end

  @impl true
  def commit(%__MODULE__{mem: mem} = mnesia) do
    with :ok <- require_valid_handle(mem.table) do
      tx_stack = get_meta!(mem.table, :tx_stack)
      rest = pop_until_tx(tx_stack)

      if rest == [] do
        case flush_to_mnesia(mnesia, force_check: true) do
          :ok ->
            :ok = Memory.commit(mem)
            put_meta!(mem.table, :tx_stack, [])
            :ok

          {:sync_error, err} ->
            # Mnesia already committed the transaction; keep ETS aligned with
            # Mnesia's committed state instead of rolling it back, close the
            # transaction stack, and return the error so the Host/Engine stops
            # and reopens from committed state.
            :ok = Memory.commit(mem)
            put_meta!(mem.table, :tx_stack, [])
            {:error, err}

          {:error, _} = err ->
            revert_failed_transaction(mem)
            err
        end
      else
        :ok = Memory.commit(mem)
        put_meta!(mem.table, :tx_stack, rest)
        :ok
      end
    end
  end

  @impl true
  def rollback(%__MODULE__{mem: mem}) do
    with :ok <- require_valid_handle(mem.table) do
      tx_stack = get_meta!(mem.table, :tx_stack)

      case find_tx_frame(tx_stack) do
        {:ok, saved_dirty, saved_pgen, rest} ->
          with :ok <- Memory.rollback(mem) do
            put_meta!(mem.table, :dirty, saved_dirty)
            put_meta!(mem.table, :pending_generation, saved_pgen)
            put_meta!(mem.table, :tx_stack, rest)
            :ok
          end

        :error ->
          case List.last(tx_stack) do
            {:savepoint, _name, saved_dirty, saved_pgen} ->
              with :ok <- Memory.rollback(mem) do
                put_meta!(mem.table, :dirty, saved_dirty)
                put_meta!(mem.table, :pending_generation, saved_pgen)
                put_meta!(mem.table, :tx_stack, [])
                :ok
              end

            _ ->
              {:error, Error.new(:mnesia, "No active transaction to roll back.")}
          end
      end
    end
  end

  @impl true
  def savepoint(%__MODULE__{mem: mem}, name) do
    with :ok <- require_valid_handle(mem.table) do
      push_tx_frame(mem.table, :savepoint, name)
      Memory.savepoint(mem, name)
    end
  end

  @impl true
  def release(%__MODULE__{mem: mem} = mnesia, name) do
    with :ok <- require_valid_handle(mem.table) do
      tx_stack = get_meta!(mem.table, :tx_stack)

      case find_savepoint_frame(tx_stack, name) do
        {:ok, _saved_dirty, _saved_pgen, []} ->
          # Outermost savepoint opened outside `begin` ends the transaction.
          case flush_to_mnesia(mnesia, force_check: false) do
            :ok ->
              with :ok <- Memory.release(mem, name) do
                put_meta!(mem.table, :tx_stack, [])
                :ok
              end

            {:sync_error, err} ->
              _ = Memory.release(mem, name)
              put_meta!(mem.table, :tx_stack, [])
              {:error, err}

            {:error, _} = err ->
              revert_failed_transaction(mem)
              err
          end

        {:ok, _saved_dirty, _saved_pgen, rest} ->
          with :ok <- Memory.release(mem, name) do
            put_meta!(mem.table, :tx_stack, rest)
            :ok
          end

        :error ->
          {:error, Error.new(:mnesia, "No savepoint named '#{name}'.")}
      end
    end
  end

  @impl true
  def rollback_to(%__MODULE__{mem: mem}, name) do
    with :ok <- require_valid_handle(mem.table) do
      tx_stack = get_meta!(mem.table, :tx_stack)

      case find_savepoint_frame(tx_stack, name) do
        {:ok, saved_dirty, saved_pgen, rest} ->
          with :ok <- Memory.rollback_to(mem, name) do
            put_meta!(mem.table, :dirty, saved_dirty)
            put_meta!(mem.table, :pending_generation, saved_pgen)
            put_meta!(mem.table, :tx_stack, rest)
            :ok
          end

        :error ->
          {:error, Error.new(:mnesia, "No savepoint named '#{name}'.")}
      end
    end
  end

  # -- Systems ----------------------------------------------------------------

  @impl true
  def system_runs(%__MODULE__{mem: mem}), do: Memory.system_runs(mem)

  @impl true
  def record_system_run(%__MODULE__{mem: mem} = mnesia, name, at) do
    require_valid_handle!(mem.table)
    before_data = Memory.snapshot_data(mem)
    :ok = Memory.record_system_run(mem, name, at)
    mark_dirty(mem.table, [{:sys, name}])
    maybe_autocommit!(mnesia, before_data, :ok)
  end

  # -- EDL history ------------------------------------------------------------

  @impl true
  def edl_ensure(%__MODULE__{mem: mem}), do: Memory.edl_ensure(mem)

  @impl true
  def edl_hash(%__MODULE__{mem: mem}), do: Memory.edl_hash(mem)

  @impl true
  def edl_put_hash(%__MODULE__{mem: mem} = mnesia, hash) do
    require_valid_handle!(mem.table)
    before_data = Memory.snapshot_data(mem)
    :ok = Memory.edl_put_hash(mem, hash)
    mark_dirty(mem.table, [{:edl, :hash}])
    maybe_autocommit!(mnesia, before_data, :ok)
  end

  @impl true
  def edl_atom_names(%__MODULE__{mem: mem}), do: Memory.edl_atom_names(mem)

  @impl true
  def edl_atom_lineage(%__MODULE__{mem: mem}, name), do: Memory.edl_atom_lineage(mem, name)

  @impl true
  def edl_replace_atoms(%__MODULE__{mem: mem} = mnesia, atoms) do
    require_valid_handle!(mem.table)
    before_data = Memory.snapshot_data(mem)
    :ok = Memory.edl_replace_atoms(mem, atoms)
    mark_dirty(mem.table, [{:edl, :atoms}])
    maybe_autocommit!(mnesia, before_data, :ok)
  end

  @impl true
  def edl_entity_lineage(%__MODULE__{mem: mem}, eid), do: Memory.edl_entity_lineage(mem, eid)

  @impl true
  def edl_put_entity_lineage(%__MODULE__{mem: mem} = mnesia, eid, bases) do
    require_valid_handle!(mem.table)
    before_data = Memory.snapshot_data(mem)
    :ok = Memory.edl_put_entity_lineage(mem, eid, bases)

    if MapSet.member?(before_data.entities, eid) do
      mark_dirty(mem.table, [{:edl, :entity_lineage, eid}])
      maybe_autocommit!(mnesia, before_data, :ok)
    else
      :ok
    end
  end

  @impl true
  def edl_script_owners(%__MODULE__{mem: mem}), do: Memory.edl_script_owners(mem)

  @impl true
  def edl_sync_entity_scripts(%__MODULE__{mem: mem} = mnesia, entries) do
    require_valid_handle!(mem.table)
    before_data = Memory.snapshot_data(mem)
    :ok = Memory.edl_sync_entity_scripts(mem, entries)
    mark_dirty(mem.table, [{:edl, :entity_scripts}])
    maybe_autocommit!(mnesia, before_data, :ok)
  end

  @impl true
  def edl_deleted_names(%__MODULE__{mem: mem}), do: Memory.edl_deleted_names(mem)

  @impl true
  def edl_put_deleted_name(%__MODULE__{mem: mem} = mnesia, name, eid) do
    require_valid_handle!(mem.table)
    before_data = Memory.snapshot_data(mem)
    :ok = Memory.edl_put_deleted_name(mem, name, eid)
    mark_dirty(mem.table, [{:edl, :deleted_name, name}])
    maybe_autocommit!(mnesia, before_data, :ok)
  end

  @impl true
  def edl_delete_deleted_name(%__MODULE__{mem: mem} = mnesia, name) do
    require_valid_handle!(mem.table)
    before_data = Memory.snapshot_data(mem)
    :ok = Memory.edl_delete_deleted_name(mem, name)
    mark_dirty(mem.table, [{:edl, :deleted_name, name}])
    maybe_autocommit!(mnesia, before_data, :ok)
  end

  @impl true
  def edl_values(%__MODULE__{mem: mem}, eid), do: Memory.edl_values(mem, eid)

  @impl true
  def edl_replace_values(%__MODULE__{mem: mem} = mnesia, eid, values) do
    require_valid_handle!(mem.table)
    before_data = Memory.snapshot_data(mem)
    :ok = Memory.edl_replace_values(mem, eid, values)

    if MapSet.member?(before_data.entities, eid) do
      mark_dirty(mem.table, [{:edl, :values, eid}])
      maybe_autocommit!(mnesia, before_data, :ok)
    else
      :ok
    end
  end

  # -- Engine state -----------------------------------------------------------

  @impl true
  def engine_ensure(%__MODULE__{mem: mem}), do: Memory.engine_ensure(mem)

  @impl true
  def engine_world_time(%__MODULE__{mem: mem}), do: Memory.engine_world_time(mem)

  @impl true
  def engine_put_world_time(%__MODULE__{mem: mem} = mnesia, ms) do
    require_valid_handle!(mem.table)
    before_data = Memory.snapshot_data(mem)
    :ok = Memory.engine_put_world_time(mem, ms)
    mark_dirty(mem.table, [:world_time])
    maybe_autocommit!(mnesia, before_data, :ok)
  end

  @impl true
  def engine_schedule_timer(%__MODULE__{mem: mem} = mnesia, timer) do
    require_valid_handle!(mem.table)
    before_data = Memory.snapshot_data(mem)

    replaced_keys =
      for t <- before_data.engine_timers,
          t["owner"] == timer.owner and t["script"] == timer.script and t["name"] == timer.name do
        {:timer, t["id"]}
      end

    {:ok, id} = Memory.engine_schedule_timer(mem, timer)
    mark_dirty(mem.table, [{:timer, id} | replaced_keys])
    maybe_autocommit!(mnesia, before_data, {:ok, id})
  end

  @impl true
  def engine_cancel_timer(%__MODULE__{mem: mem} = mnesia, owner, script, name) do
    require_valid_handle!(mem.table)
    before_data = Memory.snapshot_data(mem)

    removed_keys =
      for t <- before_data.engine_timers,
          t["owner"] == owner and t["script"] == script and t["name"] == name do
        {:timer, t["id"]}
      end

    :ok = Memory.engine_cancel_timer(mem, owner, script, name)

    if removed_keys != [] do
      mark_dirty(mem.table, removed_keys)
      maybe_autocommit!(mnesia, before_data, :ok)
    else
      :ok
    end
  end

  @impl true
  def engine_remove_timer(%__MODULE__{mem: mem} = mnesia, id) do
    require_valid_handle!(mem.table)
    before_data = Memory.snapshot_data(mem)
    :ok = Memory.engine_remove_timer(mem, id)

    if Enum.any?(before_data.engine_timers, &(&1["id"] == id)) do
      mark_dirty(mem.table, [{:timer, id}])
      maybe_autocommit!(mnesia, before_data, :ok)
    else
      :ok
    end
  end

  @impl true
  def engine_restore_timer(%__MODULE__{mem: mem} = mnesia, timer) do
    require_valid_handle!(mem.table)
    before_data = Memory.snapshot_data(mem)
    id = timer["id"]

    replaced_keys =
      for t <- before_data.engine_timers,
          t["id"] == id or
            (t["owner"] == timer["owner"] and t["script"] == timer["script"] and
               t["name"] == timer["name"]) do
        {:timer, t["id"]}
      end

    :ok = Memory.engine_restore_timer(mem, timer)
    mark_dirty(mem.table, [{:timer, id} | replaced_keys])
    maybe_autocommit!(mnesia, before_data, :ok)
  end

  @impl true
  def engine_list_timers(%__MODULE__{mem: mem}, filter),
    do: Memory.engine_list_timers(mem, filter)

  @impl true
  def engine_next_timer_at(%__MODULE__{mem: mem}), do: Memory.engine_next_timer_at(mem)

  @impl true
  def engine_insert_waiting(%__MODULE__{mem: mem} = mnesia, actor, input) do
    require_valid_handle!(mem.table)
    before_data = Memory.snapshot_data(mem)
    {:ok, id} = Memory.engine_insert_waiting(mem, actor, input)
    mark_dirty(mem.table, [{:waiting, id}])
    maybe_autocommit!(mnesia, before_data, {:ok, id})
  end

  @impl true
  def engine_delete_waiting(%__MODULE__{mem: mem} = mnesia, id) do
    require_valid_handle!(mem.table)
    before_data = Memory.snapshot_data(mem)
    :ok = Memory.engine_delete_waiting(mem, id)

    if Enum.any?(before_data.engine_waiting, fn {wid, _, _} -> wid == id end) do
      mark_dirty(mem.table, [{:waiting, id}])
      maybe_autocommit!(mnesia, before_data, :ok)
    else
      :ok
    end
  end

  @impl true
  def engine_list_waiting(%__MODULE__{mem: mem}), do: Memory.engine_list_waiting(mem)

  @impl true
  def engine_take_waiting(%__MODULE__{mem: mem} = mnesia) do
    require_valid_handle!(mem.table)
    before_data = Memory.snapshot_data(mem)
    rows = Memory.engine_take_waiting(mem)

    if before_data.engine_waiting != [] do
      dirty_keys = Enum.map(before_data.engine_waiting, fn {id, _, _} -> {:waiting, id} end)
      mark_dirty(mem.table, dirty_keys)
      maybe_autocommit!(mnesia, before_data, rows)
    else
      rows
    end
  end

  @impl true
  def engine_get_receipt(%__MODULE__{mem: mem}, key), do: Memory.engine_get_receipt(mem, key)

  @impl true
  def engine_put_receipt(%__MODULE__{mem: mem} = mnesia, %{key: key} = receipt) do
    require_valid_handle!(mem.table)
    before_data = Memory.snapshot_data(mem)
    :ok = Memory.engine_put_receipt(mem, receipt)
    mark_dirty(mem.table, [{:receipt, key}])
    maybe_autocommit!(mnesia, before_data, :ok)
  end

  @impl true
  def engine_list_receipts(%__MODULE__{mem: mem}), do: Memory.engine_list_receipts(mem)

  @impl true
  def engine_prune_receipts(%__MODULE__{mem: mem} = mnesia, opts) do
    require_valid_handle!(mem.table)
    before_data = Memory.snapshot_data(mem)
    {:ok, pruned} = Memory.engine_prune_receipts(mem, opts)

    if pruned > 0 do
      after_data = Memory.snapshot_data(mem)

      removed_keys =
        for key <- Map.keys(before_data.engine_receipts),
            not Map.has_key?(after_data.engine_receipts, key) do
          {:receipt, key}
        end

      mark_dirty(mem.table, removed_keys)
      maybe_autocommit!(mnesia, before_data, {:ok, pruned})
    else
      {:ok, 0}
    end
  end

  # -- Host collections -------------------------------------------------------

  @impl true
  def host_collections(%__MODULE__{mem: mem}), do: Memory.host_collections(mem)

  @impl true
  def host_define_collection(%__MODULE__{mem: mem} = mnesia, name, key_type) do
    require_valid_handle!(mem.table)
    before_data = Memory.snapshot_data(mem)
    :ok = Memory.host_define_collection(mem, name, key_type)
    mark_dirty(mem.table, [{:host_col, name}])
    maybe_autocommit!(mnesia, before_data, :ok)
  end

  @impl true
  def host_get(%__MODULE__{mem: mem}, collection, key_type, key),
    do: Memory.host_get(mem, collection, key_type, key)

  @impl true
  def host_put(%__MODULE__{mem: mem} = mnesia, collection, key_type, key, value) do
    require_valid_handle!(mem.table)
    before_data = Memory.snapshot_data(mem)
    :ok = Memory.host_put(mem, collection, key_type, key, value)
    mark_dirty(mem.table, [{:host_item, collection, key}])
    maybe_autocommit!(mnesia, before_data, :ok)
  end

  @impl true
  def host_delete(%__MODULE__{mem: mem} = mnesia, collection, key_type, key) do
    require_valid_handle!(mem.table)
    before_data = Memory.snapshot_data(mem)
    :ok = Memory.host_delete(mem, collection, key_type, key)
    mark_dirty(mem.table, [{:host_item, collection, key}])
    maybe_autocommit!(mnesia, before_data, :ok)
  end

  @impl true
  def host_scan(%__MODULE__{mem: mem}, collection, key_type, opts),
    do: Memory.host_scan(mem, collection, key_type, opts)

  @impl true
  def host_count(%__MODULE__{mem: mem}, collection, key_type),
    do: Memory.host_count(mem, collection, key_type)

  # -- Flushing to Mnesia -----------------------------------------------------

  defp maybe_autocommit(%__MODULE__{mem: mem} = mnesia, before_data, ok_result) do
    if Memory.in_transaction?(mem) do
      ok_result
    else
      case flush_to_mnesia(mnesia, force_check: false) do
        :ok ->
          ok_result

        {:sync_error, err} ->
          {:error, err}

        {:error, _} = err ->
          Memory.restore_data(mem, before_data)
          put_meta!(mem.table, :dirty, MapSet.new())
          put_meta!(mem.table, :pending_generation, nil)
          err
      end
    end
  end

  defp maybe_autocommit!(%__MODULE__{} = mnesia, before_data, ok_result) do
    case maybe_autocommit(mnesia, before_data, ok_result) do
      {:error, %Error{} = err} -> raise err
      result -> result
    end
  end

  defp flush_to_mnesia(
         %__MODULE__{mem: mem, table: table, storage: storage, owner: owner, sync_log: sync_log},
         opts
       ) do
    force_check? = Keyword.get(opts, :force_check, false)
    ets = mem.table
    current_data = Memory.snapshot_data(mem)
    committed_id = get_meta!(ets, :committed_world_id)
    current_lease = get_meta!(ets, :lease)
    active_gen = get_meta!(ets, :generation)
    fresh_empty? = get_meta!(ets, :fresh_empty)
    dirty = get_meta!(ets, :dirty)
    pending_gen = get_meta!(ets, :pending_generation)
    target_id = current_data.world_id
    id_changed? = target_id != committed_id

    if not force_check? and not id_changed? and pending_gen == nil and MapSet.size(dirty) == 0 do
      :ok
    else
      ops = build_mnesia_ops(current_data, dirty)

      with :ok <- require_not_in_mnesia_transaction(),
           {:ok, new_lease} <-
             maybe_acquire_new_lock(table, committed_id, target_id, current_lease, owner) do
        tx_result =
          :mnesia.transaction(fn ->
            verify_writer_meta!(table, committed_id, active_gen)

            next_gen =
              cond do
                id_changed? ->
                  handoff_world_identity!(table, committed_id, target_id, pending_gen)

                pending_gen != nil ->
                  update_writer_generation!(
                    table,
                    committed_id,
                    active_gen,
                    fresh_empty?,
                    pending_gen
                  )

                true ->
                  active_gen
              end

            Enum.each(ops, fn
              {:put, subkey, value} -> :mnesia.write({table, {target_id, subkey}, value})
              {:delete, subkey} -> :mnesia.delete({table, {target_id, subkey}})
            end)

            {:ok, next_gen}
          end)

        case tx_result do
          {:atomic, {:ok, next_gen}} ->
            if id_changed?, do: release_writer_lock(table, committed_id, current_lease)

            put_meta!(ets, :committed_world_id, target_id)
            put_meta!(ets, :lease, new_lease)
            put_meta!(ets, :generation, next_gen)
            put_meta!(ets, :fresh_empty, false)
            put_meta!(ets, :dirty, MapSet.new())
            put_meta!(ets, :pending_generation, nil)

            case maybe_sync_log(storage, sync_log) do
              :ok ->
                :ok

              {:error, err} ->
                put_meta!(ets, :invalidated, err)
                {:sync_error, err}
            end

          {:aborted, reason} ->
            if id_changed?, do: release_writer_lock(table, target_id, new_lease)
            {:error, abort_to_error(reason)}
        end
      end
    end
  end

  defp maybe_acquire_new_lock(_table, same, same, current_lease, _owner),
    do: {:ok, current_lease}

  defp maybe_acquire_new_lock(table, _old, target_id, _current_lease, owner),
    do: acquire_writer_lock(table, target_id, owner)

  defp verify_writer_meta!(table, world_id, expected_gen) do
    case :mnesia.wread({table, {world_id, :meta}}) do
      [{^table, {^world_id, :meta}, %{format: @format_version, writer_generation: ^expected_gen}}] ->
        :ok

      [{^table, {^world_id, :meta}, %{format: format}}] when format != @format_version ->
        :mnesia.abort({:invalid_format, format})

      [{^table, {^world_id, :meta}, %{writer_generation: actual_gen}}] ->
        :mnesia.abort({:stale_writer, expected_gen, actual_gen})

      [] ->
        :mnesia.abort({:missing_meta, world_id})

      other ->
        :mnesia.abort({:invalid_format, other})
    end
  end

  defp handoff_world_identity!(table, old_id, target_id, pending_gen) do
    existing_meta = :mnesia.wread({table, {target_id, :meta}})

    existing_records =
      :mnesia.select(table, [{{table, {target_id, :"$1"}, :"$2"}, [], [{{:"$1", :"$2"}}]}])

    has_state? =
      Enum.any?(existing_records, fn
        {:meta, _} -> false
        {:world_time, 0} -> false
        _ -> true
      end)

    if has_state? do
      :mnesia.abort({:lossy_transfer, target_id})
    end

    next_gen =
      case existing_meta do
        [] ->
          pending_gen || 1

        [{^table, {^target_id, :meta}, %{format: format, writer_generation: existing_gen}}]
        when is_integer(format) and is_integer(existing_gen) ->
          cond do
            format < 1 or existing_gen < 1 ->
              :mnesia.abort({:invalid_format, {format, existing_gen}})

            format > @format_version ->
              :mnesia.abort({:newer_format, format})

            pending_gen != nil and pending_gen <= existing_gen ->
              :mnesia.abort({:authority_required, existing_gen, pending_gen})

            true ->
              pending_gen || existing_gen + 1
          end

        other ->
          :mnesia.abort({:invalid_format, other})
      end

    :mnesia.delete({table, {old_id, :meta}})

    :mnesia.write(
      {table, {target_id, :meta}, %{format: @format_version, writer_generation: next_gen}}
    )

    next_gen
  end

  defp update_writer_generation!(table, world_id, active_gen, fresh_empty?, pending_gen) do
    if not fresh_empty? and pending_gen <= active_gen do
      :mnesia.abort({:authority_required, active_gen, pending_gen})
    end

    :mnesia.write(
      {table, {world_id, :meta}, %{format: @format_version, writer_generation: pending_gen}}
    )

    pending_gen
  end

  defp build_mnesia_ops(%Data{} = data, dirty) do
    Enum.map(dirty, fn subkey ->
      case value_for_subkey(data, subkey) do
        {:put, value} -> {:put, subkey, value}
        :delete -> {:delete, subkey}
      end
    end)
  end

  defp value_for_subkey(data, :world_time), do: {:put, data.engine_world_time}

  defp value_for_subkey(data, {:component_definition, name}) do
    case Map.fetch(data.definitions, name) do
      {:ok, comp} -> {:put, comp}
      :error -> :delete
    end
  end

  defp value_for_subkey(data, {:ent, eid}) do
    if MapSet.member?(data.entities, eid), do: {:put, true}, else: :delete
  end

  defp value_for_subkey(data, {:comp, name, eid}) do
    case get_in(data.tables, [name, eid]) do
      nil -> :delete
      row -> {:put, row}
    end
  end

  defp value_for_subkey(data, {:sys, name}) do
    case Map.fetch(data.system_runs, name) do
      {:ok, at} -> {:put, at}
      :error -> :delete
    end
  end

  defp value_for_subkey(data, {:host_col, name}) do
    case Map.fetch(data.host_collections, name) do
      {:ok, kt} -> {:put, kt}
      :error -> :delete
    end
  end

  defp value_for_subkey(data, {:host_item, name, key}) do
    case data.host_items |> Map.get(name, %{}) |> Map.fetch(key) do
      {:ok, val} -> {:put, val}
      :error -> :delete
    end
  end

  defp value_for_subkey(data, {:timer, id}) do
    case Enum.find(data.engine_timers, &(&1["id"] == id)) do
      nil -> :delete
      timer -> {:put, timer}
    end
  end

  defp value_for_subkey(data, {:waiting, id}) do
    case Enum.find(data.engine_waiting, fn {wid, _, _} -> wid == id end) do
      nil -> :delete
      {^id, actor, input} -> {:put, {actor, input}}
    end
  end

  defp value_for_subkey(data, {:receipt, key}) do
    case Map.fetch(data.engine_receipts, key) do
      {:ok, receipt} -> {:put, receipt}
      :error -> :delete
    end
  end

  defp value_for_subkey(data, {:edl, :hash}) do
    if data.edl_hash == nil, do: :delete, else: {:put, data.edl_hash}
  end

  defp value_for_subkey(data, {:edl, :atoms}) do
    if data.edl_atoms == [], do: :delete, else: {:put, data.edl_atoms}
  end

  defp value_for_subkey(data, {:edl, :entity_scripts}) do
    if data.edl_entity_scripts == [], do: :delete, else: {:put, data.edl_entity_scripts}
  end

  defp value_for_subkey(data, {:edl, :entity_lineage, eid}) do
    case Map.fetch(data.edl_entity_lineage, eid) do
      {:ok, bases} -> {:put, bases}
      :error -> :delete
    end
  end

  defp value_for_subkey(data, {:edl, :deleted_name, name}) do
    case Map.fetch(data.edl_deleted_names, name) do
      {:ok, eid} -> {:put, eid}
      :error -> :delete
    end
  end

  defp value_for_subkey(data, {:edl, :values, eid}) do
    case Map.fetch(data.edl_values, eid) do
      {:ok, vals} -> {:put, vals}
      :error -> :delete
    end
  end

  # -- Loading from Mnesia ----------------------------------------------------

  defp load_or_create_world(table, world_id) do
    case :mnesia.transaction(fn ->
           case :mnesia.wread({table, {world_id, :meta}}) do
             [] ->
               :mnesia.write(
                 {table, {world_id, :meta}, %{format: @format_version, writer_generation: 1}}
               )

               {:new, 1}

             [{^table, {^world_id, :meta}, %{format: format, writer_generation: gen}}]
             when is_integer(format) and is_integer(gen) ->
               cond do
                 format < 1 or gen < 1 ->
                   :mnesia.abort({:invalid_format, {format, gen}})

                 format > @format_version ->
                   :mnesia.abort({:newer_format, format})

                 true ->
                   next_gen = gen + 1

                   :mnesia.write(
                     {table, {world_id, :meta},
                      %{format: @format_version, writer_generation: next_gen}}
                   )

                   records =
                     :mnesia.select(table, [
                       {{table, {world_id, :"$1"}, :"$2"}, [], [{{:"$1", :"$2"}}]}
                     ])

                   {:existing, next_gen, records}
               end

             other ->
               :mnesia.abort({:invalid_format, other})
           end
         end) do
      {:atomic, {:new, gen}} ->
        {:ok, %Data{world_id: world_id}, gen, true, 0, 0}

      {:atomic, {:existing, gen, records}} ->
        {data, next_timer_id, next_waiting_id} = hydrate_data(world_id, records)
        {:ok, data, gen, false, next_timer_id, next_waiting_id}

      {:aborted, reason} ->
        {:error, abort_to_error(reason)}
    end
  end

  defp hydrate_data(world_id, records) do
    acc = %{
      data: %Data{world_id: world_id},
      timers: [],
      waiting: []
    }

    hydrated =
      Enum.reduce(records, acc, fn
        {:meta, _}, state ->
          state

        {:world_time, ms}, %{data: d} = state ->
          %{state | data: %{d | engine_world_time: ms}}

        {{:component_definition, name}, comp}, %{data: d} = state ->
          %{
            state
            | data: %{
                d
                | definitions: Map.put(d.definitions, name, comp),
                  tables: Map.put_new(d.tables, name, %{})
              }
          }

        {{:ent, eid}, true}, %{data: d} = state ->
          %{state | data: %{d | entities: MapSet.put(d.entities, eid)}}

        {{:comp, name, eid}, row}, %{data: d} = state ->
          comp_rows = d.tables |> Map.get(name, %{}) |> Map.put(eid, row)
          %{state | data: %{d | tables: Map.put(d.tables, name, comp_rows)}}

        {{:sys, name}, at}, %{data: d} = state ->
          %{state | data: %{d | system_runs: Map.put(d.system_runs, name, at)}}

        {{:host_col, name}, kt}, %{data: d} = state ->
          %{
            state
            | data: %{
                d
                | host_collections: Map.put(d.host_collections, name, kt),
                  host_items: Map.put_new(d.host_items, name, %{})
              }
          }

        {{:host_item, name, key}, val}, %{data: d} = state ->
          items = d.host_items |> Map.get(name, %{}) |> Map.put(key, val)
          %{state | data: %{d | host_items: Map.put(d.host_items, name, items)}}

        {{:timer, _id}, timer}, %{timers: timers} = state ->
          %{state | timers: [timer | timers]}

        {{:waiting, id}, {actor, input}}, %{waiting: waiting} = state ->
          %{state | waiting: [{id, actor, input} | waiting]}

        {{:receipt, key}, receipt}, %{data: d} = state ->
          %{state | data: %{d | engine_receipts: Map.put(d.engine_receipts, key, receipt)}}

        {{:edl, :hash}, hash}, %{data: d} = state ->
          %{state | data: %{d | edl_hash: hash}}

        {{:edl, :atoms}, atoms}, %{data: d} = state ->
          atom_map = Map.new(atoms, &{&1.name, &1.bases})
          %{state | data: %{d | edl_atoms: atoms, edl_atom_map: atom_map}}

        {{:edl, :entity_scripts}, scripts}, %{data: d} = state ->
          %{state | data: %{d | edl_entity_scripts: scripts}}

        {{:edl, :entity_lineage, eid}, bases}, %{data: d} = state ->
          %{state | data: %{d | edl_entity_lineage: Map.put(d.edl_entity_lineage, eid, bases)}}

        {{:edl, :deleted_name, name}, eid}, %{data: d} = state ->
          %{state | data: %{d | edl_deleted_names: Map.put(d.edl_deleted_names, name, eid)}}

        {{:edl, :values, eid}, vals}, %{data: d} = state ->
          %{state | data: %{d | edl_values: Map.put(d.edl_values, eid, vals)}}
      end)

    sorted_timers = Enum.sort_by(hydrated.timers, & &1["id"])
    sorted_waiting = Enum.sort_by(hydrated.waiting, &elem(&1, 0))

    next_timer_id =
      case sorted_timers do
        [] -> 0
        list -> list |> List.last() |> Map.fetch!("id")
      end

    next_waiting_id =
      case sorted_waiting do
        [] -> 0
        list -> list |> List.last() |> elem(0)
      end

    data = %{
      hydrated.data
      | engine_timers: sorted_timers,
        engine_waiting: sorted_waiting
    }

    {data, next_timer_id, next_waiting_id}
  end

  # -- Dirty tracking helpers -------------------------------------------------

  defp dirty_keys_for_delete(%Data{} = before_data, %Data{} = after_data) do
    deleted_eids = MapSet.difference(before_data.entities, after_data.entities)

    if MapSet.size(deleted_eids) == 0 do
      []
    else
      ent_keys = Enum.map(deleted_eids, &{:ent, &1})

      comp_keys =
        Enum.flat_map(before_data.tables, fn {comp_name, before_rows} ->
          after_rows = Map.get(after_data.tables, comp_name, %{})

          if before_rows === after_rows do
            []
          else
            for {h_eid, old_row} <- before_rows,
                Map.get(after_rows, h_eid) !== old_row do
              {:comp, comp_name, h_eid}
            end
          end
        end)

      deleted_name_keys =
        if before_data.edl_deleted_names === after_data.edl_deleted_names do
          []
        else
          for {name, eid} <- after_data.edl_deleted_names,
              Map.get(before_data.edl_deleted_names, name) !== eid do
            {:edl, :deleted_name, name}
          end
        end

      lineage_keys =
        if before_data.edl_entity_lineage === after_data.edl_entity_lineage do
          []
        else
          for eid <- deleted_eids, Map.has_key?(before_data.edl_entity_lineage, eid) do
            {:edl, :entity_lineage, eid}
          end
        end

      values_keys =
        if before_data.edl_values === after_data.edl_values do
          []
        else
          for eid <- deleted_eids, Map.has_key?(before_data.edl_values, eid) do
            {:edl, :values, eid}
          end
        end

      script_keys =
        if before_data.edl_entity_scripts === after_data.edl_entity_scripts,
          do: [],
          else: [{:edl, :entity_scripts}]

      timer_keys =
        if before_data.engine_timers === after_data.engine_timers do
          []
        else
          for t <- before_data.engine_timers, MapSet.member?(deleted_eids, t["owner"]) do
            {:timer, t["id"]}
          end
        end

      ent_keys ++
        comp_keys ++
        deleted_name_keys ++ lineage_keys ++ values_keys ++ script_keys ++ timer_keys
    end
  end

  defp mark_dirty(ets, keys) do
    dirty = get_meta!(ets, :dirty)
    updated = Enum.reduce(keys, dirty, &MapSet.put(&2, &1))
    put_meta!(ets, :dirty, updated)
  end

  defp push_tx_frame(ets, kind, name) do
    dirty = get_meta!(ets, :dirty)
    pgen = get_meta!(ets, :pending_generation)
    stack = get_meta!(ets, :tx_stack)
    put_meta!(ets, :tx_stack, [{kind, name, dirty, pgen} | stack])
  end

  defp pop_until_tx([]), do: []
  defp pop_until_tx([{:tx, _, _, _} | rest]), do: rest
  defp pop_until_tx([_ | rest]), do: pop_until_tx(rest)

  defp find_tx_frame([]), do: :error

  defp find_tx_frame([{:tx, _, dirty, pgen} | rest]), do: {:ok, dirty, pgen, rest}
  defp find_tx_frame([_ | rest]), do: find_tx_frame(rest)

  defp find_savepoint_frame([], _name), do: :error

  defp find_savepoint_frame([{:savepoint, name, dirty, pgen} | rest], name),
    do: {:ok, dirty, pgen, rest}

  defp find_savepoint_frame([_ | rest], name), do: find_savepoint_frame(rest, name)

  defp revert_failed_transaction(%Memory{table: ets} = mem) do
    _ = Memory.rollback(mem)
    put_meta!(ets, :tx_stack, [])
    put_meta!(ets, :dirty, MapSet.new())
    put_meta!(ets, :pending_generation, nil)
    :ok
  end

  defp require_valid_handle(ets) do
    case get_meta!(ets, :invalidated) do
      nil -> :ok
      %Error{} = err -> {:error, err}
    end
  end

  defp require_valid_handle!(ets) do
    case require_valid_handle(ets) do
      :ok -> :ok
      {:error, %Error{} = err} -> raise err
    end
  end

  defp get_meta!(ets, key), do: :ets.lookup_element(ets, {:mnesia, key}, 2)
  defp put_meta!(ets, key, val), do: :ets.insert(ets, {{:mnesia, key}, val})

  # -- Mnesia setup & locking helpers -----------------------------------------

  defp maybe_sync_log(:disc_copies, sync_log) do
    case sync_log.() do
      :ok -> :ok
      {:error, reason} -> {:error, mnesia_error("sync_log", reason)}
    end
  end

  defp maybe_sync_log(:ram_copies, _sync_log), do: :ok

  defp require_mnesia_running do
    if not Code.ensure_loaded?(:mnesia) do
      {:error,
       Error.new(
         :unavailable_backend,
         "Mnesia is not available in this Erlang/OTP runtime."
       )}
    else
      case :mnesia.system_info(:is_running) do
        :yes ->
          :ok

        other ->
          {:error,
           Error.new(
             :unavailable_backend,
             "Mnesia is not running (status: #{inspect(other)}). Configure and start Mnesia in the Host before opening an OdgnEcs.Mnesia World."
           )}
      end
    end
  end

  defp require_not_in_mnesia_transaction do
    if :mnesia.is_transaction() do
      {:error,
       Error.new(
         :mnesia,
         "OdgnEcs.Mnesia cannot run inside an enclosing :mnesia.transaction/1."
       )}
    else
      :ok
    end
  end

  defp resolve_world_id(nil), do: {:ok, Format.generate_world_id()}
  defp resolve_world_id(id), do: Format.normalise_world_id(id)

  defp validate_table(table)
       when is_atom(table) and table not in [nil, true, false],
       do: {:ok, table}

  defp validate_table(other),
    do:
      {:error, Error.new(:invalid_value, "Mnesia :table must be an atom, got #{inspect(other)}.")}

  defp validate_storage(storage) when storage in [:disc_copies, :ram_copies], do: {:ok, storage}

  defp validate_storage(other),
    do:
      {:error,
       Error.new(
         :invalid_value,
         "Mnesia :storage must be :disc_copies or :ram_copies, got #{inspect(other)}."
       )}

  defp validate_timeout(:infinity), do: {:ok, :infinity}
  defp validate_timeout(ms) when is_integer(ms) and ms >= 0, do: {:ok, ms}

  defp validate_timeout(other),
    do:
      {:error,
       Error.new(
         :invalid_value,
         "Mnesia :timeout must be :infinity or a non-negative integer, got #{inspect(other)}."
       )}

  defp validate_sync_log(fun) when is_function(fun, 0), do: {:ok, fun}

  defp validate_sync_log(other),
    do:
      {:error,
       Error.new(
         :invalid_value,
         "Mnesia :sync_log must be a 0-arity function, got #{inspect(other)}."
       )}

  defp table_exists?(table), do: table in :mnesia.system_info(:tables)

  defp do_ensure_table(table, storage, timeout) do
    if table_exists?(table) do
      with :ok <- verify_existing_table(table, storage) do
        wait_for_table(table, timeout)
      end
    else
      with :ok <- verify_schema_for_storage(storage) do
        create_opts = [
          {storage, [node()]},
          {:type, :set},
          {:attributes, [:key, :value]}
        ]

        case :mnesia.create_table(table, create_opts) do
          {:atomic, :ok} ->
            wait_for_table(table, timeout)

          {:aborted, {:already_exists, ^table}} ->
            with :ok <- verify_existing_table(table, storage) do
              wait_for_table(table, timeout)
            end

          {:aborted, reason} ->
            {:error, mnesia_error("create_table #{inspect(table)}", reason)}
        end
      end
    end
  end

  defp verify_schema_for_storage(:ram_copies), do: :ok

  defp verify_schema_for_storage(:disc_copies) do
    case :mnesia.table_info(:schema, :storage_type) do
      :disc_copies ->
        :ok

      other ->
        {:error,
         Error.new(
           :mnesia,
           "Mnesia schema on #{inspect(node())} uses #{inspect(other)}, not :disc_copies. " <>
             "Create a disk schema with :mnesia.create_schema([node()]) before starting Mnesia, " <>
             "or pass storage: :ram_copies explicitly."
         )}
    end
  end

  defp require_local_copy(table) do
    case :mnesia.table_info(table, :storage_type) do
      :unknown ->
        holders =
          (:mnesia.table_info(table, :disc_copies) ++
             :mnesia.table_info(table, :ram_copies) ++
             :mnesia.table_info(table, :disc_only_copies))
          |> Enum.uniq()
          |> Enum.sort()

        {:error,
         Error.new(
           :mnesia,
           "Mnesia table #{inspect(table)} has no local copy on #{inspect(node())} " <>
             "(held on #{inspect(holders)})."
         )}

      _storage ->
        :ok
    end
  end

  defp verify_existing_table(table, expected_storage) do
    with :ok <- require_local_copy(table) do
      actual_storage = :mnesia.table_info(table, :storage_type)
      actual_type = :mnesia.table_info(table, :type)
      actual_attrs = :mnesia.table_info(table, :attributes)

      cond do
        actual_storage != expected_storage ->
          {:error,
           Error.new(
             :mnesia,
             "Mnesia table #{inspect(table)} uses #{inspect(actual_storage)}, not requested #{inspect(expected_storage)}."
           )}

        actual_type != :set or actual_attrs != [:key, :value] ->
          {:error,
           Error.new(
             :mnesia,
             "Mnesia table #{inspect(table)} has incompatible schema (type: #{inspect(actual_type)}, attributes: #{inspect(actual_attrs)})."
           )}

        true ->
          :ok
      end
    end
  end

  defp wait_for_table(table, timeout) do
    case :mnesia.wait_for_tables([table], timeout) do
      :ok ->
        :ok

      {:timeout, remaining} ->
        {:error,
         Error.new(:mnesia, "Timed out waiting for Mnesia table(s): #{inspect(remaining)}.")}

      {:error, reason} ->
        {:error, mnesia_error("wait_for_tables #{inspect(table)}", reason)}
    end
  end

  defp acquire_writer_lock(table, world_id, owner_pid) do
    case WriterLock.acquire(table, world_id, owner_pid) do
      {:ok, lease} ->
        {:ok, lease}

      {:error, pid} ->
        {:error,
         Error.new(
           :mnesia,
           "World '#{world_id}' in Mnesia table #{inspect(table)} already has an active Writer (#{inspect(pid)})."
         )}
    end
  end

  defp release_writer_lock(table, world_id, lease) do
    WriterLock.release(table, world_id, lease)
  end

  defp abort_to_error({:newer_format, format}) do
    Error.new(
      :newer_format,
      "The Mnesia World uses format #{format}, newer than format #{@format_version}, " <>
        "the newest this library knows. It was left unchanged."
    )
  end

  defp abort_to_error({:invalid_format, detail}) do
    Error.new(:invalid_format, "The Mnesia World metadata is invalid: #{inspect(detail)}.")
  end

  defp abort_to_error({:lossy_transfer, world_id}) do
    Error.new(
      :lossy_transfer,
      "Destination Mnesia World '#{world_id}' already holds committed state."
    )
  end

  defp abort_to_error({:authority_required, existing_gen, supplied_gen}) do
    Error.new(
      :authority_required,
      "Restoring requires a Writer generation strictly greater than #{existing_gen}, got #{supplied_gen}."
    )
  end

  defp abort_to_error({:stale_writer, expected_gen, actual_gen}) do
    Error.new(
      :mnesia,
      "Writer generation #{expected_gen} is stale (current persisted generation is #{actual_gen})."
    )
  end

  defp abort_to_error({:missing_meta, world_id}) do
    Error.new(:mnesia, "Persisted metadata for World '#{world_id}' is missing.")
  end

  defp abort_to_error(reason), do: mnesia_error("transaction", reason)

  defp mnesia_error(op, reason) do
    Error.new(:mnesia, "Mnesia #{op} failed: #{inspect(reason)}")
  end
end
