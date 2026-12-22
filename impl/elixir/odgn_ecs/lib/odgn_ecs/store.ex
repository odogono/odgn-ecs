defmodule OdgnEcs.Store do
  @moduledoc """
  The contract between `OdgnEcs` and a storage backend, which holds a
  World's state (ADR 0004, ADR 0005).

  **Experimental.** It may change in any release until both memory and
  SQLite have implemented it, and third-party backends aren't supported
  until then.

  `OdgnEcs` checks every operation before a backend sees it: definitions
  are valid, redefinitions compatible, values checked with defaults applied,
  and queries normalised. A backend carries out the operation in its own
  way, and gives the results and errors that `spec/store.md` requires.
  The shared corpus holds every backend to them.

  Every callback takes the backend's `state`, an opaque term `open/2` made.
  No callback takes or returns a driver handle, SQL or anything else
  particular to one backend. Values are ECS values: integers, floats,
  booleans, strings and JSON terms.

  A backend's errors are `OdgnEcs.Error`s with the portable kinds, or a
  kind named after the backend, such as `:sqlite`, for any other failure.
  """

  alias OdgnEcs.{Component, Error}

  @type state :: term()
  @type eid :: pos_integer()
  @type values :: [term()]

  @typedoc """
  A query, normalised by `OdgnEcs`:

    * `:with` - components every result has, each defined, including
      those `:where` names.
    * `:where` - `{component, property, op, value}`, every property known
      and every op valid; `:in` always has a list. A value may be of another
      kind than its property, and then equals nothing and has no order
      (`OdgnEcs.Condition`). For a `:json` or `:array` property it is JSON
      as it would read back.
    * `:eids` - only these entities, or `nil`.
    * `:order_by` - `{component, property, :asc | :desc}`.
    * `:limit` - at most this many, or `nil`.
    * `:components` - the definition of every component the query names.
  """
  @type query :: %{
          with: [String.t()],
          where: [{String.t(), String.t(), atom(), term()}],
          eids: [eid()] | nil,
          order_by: [{String.t(), String.t(), :asc | :desc}],
          limit: non_neg_integer() | nil,
          components: %{String.t() => Component.t()}
        }

  @typedoc "How a component changes, as `OdgnEcs.Component.changes/2` says."
  @type change ::
          {:add, OdgnEcs.Column.t()}
          | {:fill, OdgnEcs.Column.t()}
          | {:drop, String.t()}
          | :rebuild

  @doc "Opens a World. What `target` is depends on the backend, such as a path."
  @callback open(target :: term(), opts :: keyword()) :: {:ok, state()} | {:error, Error.t()}

  @doc "Closes the World. Changes not yet committed are lost."
  @callback close(state()) :: :ok

  @doc "The World's stable UUID."
  @callback world_id(state()) :: String.t()

  @doc "Updates the World's canonical UUID (used by Restore and Fork on an empty destination)."
  @callback set_world_id(state(), String.t()) :: :ok | {:error, Error.t()}

  @doc "True when a transaction or savepoint is currently open on this backend."
  @callback in_transaction?(state()) :: boolean()

  @doc """
  Reports committed state without materialising a snapshot or creating tables.
  Clocks count when non-zero. Identity, Change sets and allocation counters are excluded.
  """
  @callback present_state(state()) :: %{
              entities: boolean(),
              components: boolean(),
              edl: boolean(),
              systems: boolean(),
              host: boolean(),
              timers: boolean(),
              receipts: boolean(),
              waiting: boolean(),
              world_time: boolean(),
              frame_time: boolean(),
              custom_tables: boolean(),
              unknown_metadata: boolean()
            }

  @doc "The definitions the World holds."
  @callback definitions(state()) :: [Component.t()]

  @doc "The definition the World holds under `name`, or `nil`."
  @callback definition(state(), name :: String.t()) :: Component.t() | nil

  @doc """
  Makes the World hold `next`, all or nothing. `previous` is what it held,
  or `nil`, and `changes` how its components change; empty when `previous`
  and `next` are the same, which is still called.
  """
  @callback define(state(), previous :: Component.t() | nil, next :: Component.t(), [change()]) ::
              :ok | {:error, Error.t()}

  @doc "Largest live Entity ID on open, or zero for an empty World."
  @callback largest_entity_id(state()) :: non_neg_integer()

  @doc "Inserts a supplied Entity ID known to be absent."
  @callback insert_entity(state(), eid()) :: :ok

  @doc "Whether the entity exists."
  @callback exists?(state(), eid()) :: boolean()

  @doc """
  Deletes an entity and its components, applying the Reference actions of
  everything that refers to it, all or nothing. A `:restrict` Reference
  refuses it with a `:referenced` error.
  """
  @callback delete(state(), eid()) :: :ok | {:error, Error.t()}

  @doc "Every entity, in ascending id order."
  @callback entities(state()) :: [eid()]

  @doc """
  Writes each `{eid, values}` row of the component, replacing it whole, all
  or nothing. Values are in column order, checked, with defaults applied.
  Fails with `:unknown_entity` or `:constraint`.
  """
  @callback write(state(), Component.t(), [{eid(), values()}]) :: :ok | {:error, Error.t()}

  @doc "Takes a component from an entity. Nothing happens if it has none."
  @callback remove(state(), Component.t(), eid()) :: :ok | {:error, Error.t()}

  @doc """
  The entities the query finds, in its order, each with its data for the
  `selected` components it has.
  """
  @callback select(state(), query(), selected :: [Component.t()]) :: [
              {eid(), %{String.t() => map()}}
            ]

  @doc "The same ordered notes as take_changes/1, leaving the next take intact."
  @callback peek_changes(state()) :: [{eid(), String.t(), existed :: boolean()}]

  @doc """
  The components touched since the changes were last taken, in entity then
  component order, with whether each entity had it before, and starts again.
  """
  @callback take_changes(state()) :: [{eid(), String.t(), existed :: boolean()}]

  @callback begin(state()) :: :ok | {:error, Error.t()}
  @callback commit(state()) :: :ok | {:error, Error.t()}
  @callback rollback(state()) :: :ok | {:error, Error.t()}
  @callback savepoint(state(), name :: String.t()) :: :ok | {:error, Error.t()}
  @callback release(state(), name :: String.t()) :: :ok | {:error, Error.t()}

  @doc "Undoes the changes since the savepoint, and ends it."
  @callback rollback_to(state(), name :: String.t()) :: :ok | {:error, Error.t()}

  @doc "Each System's recorded time (arming or run), in its caller's units."
  @callback system_runs(state()) :: %{String.t() => integer()}

  @doc "Records that the System ran at `at`."
  @callback record_system_run(state(), name :: String.t(), at :: integer()) :: :ok

  # -- EDL history ------------------------------------------------------------

  @typedoc "An atom or entity that owns a Script, with the Script's source path."
  @type script_owner ::
          %{kind: :atom, name: String.t(), src: String.t()}
          | %{kind: :entity, eid: eid(), src: String.t()}

  @typedoc "An atom's Lineage and optional Script path, in EDL declaration order."
  @type edl_atom :: %{name: String.t(), bases: [String.t()], src: String.t() | nil}

  @doc "Ensures EDL storage and deleted-name tracking are ready."
  @callback edl_ensure(state()) :: :ok

  @doc "The hash of the EDL the World was last built or migrated from, or `nil`."
  @callback edl_hash(state()) :: String.t() | nil

  @doc "Records the EDL hash."
  @callback edl_put_hash(state(), hash :: String.t()) :: :ok

  @doc "Every recorded atom name, in EDL declaration order."
  @callback edl_atom_names(state()) :: [String.t()]

  @doc "The ordered base atoms an atom extends, or `nil` if no such atom."
  @callback edl_atom_lineage(state(), name :: String.t()) :: [String.t()] | nil

  @doc "Replaces all atoms' Lineage and Script ownership in declaration order."
  @callback edl_replace_atoms(state(), [edl_atom()]) :: :ok

  @doc "The ordered base atoms a live entity was built from (empty if none or deleted)."
  @callback edl_entity_lineage(state(), eid()) :: [String.t()]

  @doc "Records an entity's ordered base atoms."
  @callback edl_put_entity_lineage(state(), eid(), bases :: [String.t()]) :: :ok

  @doc """
  Live Script owners: current Atoms in declaration order, then current entities
  in declaration order, then surviving unmentioned entities in their previous
  relative order. Deleted entities are excluded.
  """
  @callback edl_script_owners(state()) :: [script_owner()]

  @doc """
  Updates Script ownership for the mentioned entities in declaration order
  (`nil` removes a Script) and appends any surviving unmentioned entity Script
  owners in their previous relative order.
  """
  @callback edl_sync_entity_scripts(state(), [{eid(), String.t() | nil}]) :: :ok

  @doc "Every deleted Definition name with the entity ID it previously held."
  @callback edl_deleted_names(state()) :: %{String.t() => eid()}

  @doc "Records a deleted Definition name with its historical entity ID."
  @callback edl_put_deleted_name(state(), name :: String.t(), eid()) :: :ok

  @doc "Forgets a deleted Definition name."
  @callback edl_delete_deleted_name(state(), name :: String.t()) :: :ok

  @doc "The normalised component values the EDL last set on a live entity."
  @callback edl_values(state(), eid()) :: %{String.t() => map()}

  @doc "Replaces the normalised component values the EDL last set on an entity."
  @callback edl_replace_values(state(), eid(), %{String.t() => map()}) :: :ok

  # -- Engine state -----------------------------------------------------------

  @typedoc "A scheduled timer as the Store holds it."
  @type stored_timer :: %{
          required(String.t()) => term()
        }

  @typedoc "A timer to schedule, with already-encoded arguments."
  @type new_timer :: %{
          owner: eid(),
          script: String.t(),
          name: String.t(),
          at: integer(),
          message: String.t(),
          args: String.t()
        }

  @typedoc "Filter options for `engine_list_timers/2`."
  @type timer_filter :: [
          {:due_at, integer()} | {:id, integer()} | {:owner, eid()} | {:script, String.t()}
        ]

  @typedoc "A Waiting input as a restart reports it."
  @type stored_waiting :: %{actor: eid() | nil, input: String.t()}

  @typedoc "A committed Step receipt keyed by its Host-supplied Idempotency key."
  @type engine_receipt :: %{
          required(:key) => String.t(),
          required(:world_time) => integer(),
          required(:has_result) => boolean(),
          optional(:result) => term()
        }

  @typedoc "Options for `engine_prune_receipts/2`."
  @type prune_receipts_opt :: {:keys, [String.t()]} | {:before_world_time, integer()}

  @doc "Ensures engine storage is ready."
  @callback engine_ensure(state()) :: :ok

  @doc "Last committed integer World time in milliseconds (0 if unset)."
  @callback engine_world_time(state()) :: integer()

  @doc "Records integer World time in milliseconds."
  @callback engine_put_world_time(state(), ms :: integer()) :: :ok

  @doc """
  Schedules a timer, atomically replacing any existing timer of the same
  `{owner, script, name}`. Returns `{:ok, id}` with an id strictly higher than
  any previously allocated id on this open backend.
  """
  @callback engine_schedule_timer(state(), new_timer()) :: {:ok, integer()}

  @doc "Removes the timer of this owner, script and name, if any."
  @callback engine_cancel_timer(state(), owner :: eid(), script :: String.t(), name :: String.t()) ::
              :ok

  @doc "Removes a timer by id."
  @callback engine_remove_timer(state(), id :: integer()) :: :ok

  @doc "Restores a timer preserving its exact `id` and advances the timer ID counter past it."
  @callback engine_restore_timer(state(), stored_timer()) :: :ok

  @doc """
  Lists timers matching `filter`. Ordered by `(at, id)` when `:due_at` is set,
  and by `id` otherwise.
  """
  @callback engine_list_timers(state(), timer_filter()) :: [stored_timer()]

  @doc "Earliest scheduled timer deadline in microseconds, or `nil`."
  @callback engine_next_timer_at(state()) :: integer() | nil

  @doc "Inserts a Waiting input and returns `{:ok, id}`."
  @callback engine_insert_waiting(state(), actor :: eid() | nil, input :: String.t()) ::
              {:ok, integer()}

  @doc "Removes a Waiting input row by id."
  @callback engine_delete_waiting(state(), id :: integer()) :: :ok

  @doc "Lists all Waiting inputs in insertion order without removing them."
  @callback engine_list_waiting(state()) :: [stored_waiting()]

  @doc "Takes all Waiting inputs in insertion order and clears them."
  @callback engine_take_waiting(state()) :: [stored_waiting()]

  @doc "Reads a Step receipt by Idempotency key, or `:not_found`."
  @callback engine_get_receipt(state(), key :: String.t()) ::
              {:ok, engine_receipt()} | :not_found

  @doc "Persists a Step receipt atomically in the active transaction."
  @callback engine_put_receipt(state(), engine_receipt()) :: :ok

  @doc "Lists all committed Step receipts ordered by key ascending."
  @callback engine_list_receipts(state()) :: [engine_receipt()]

  @doc "Prunes matching Step receipts and returns `{:ok, count}`."
  @callback engine_prune_receipts(state(), [prune_receipts_opt()]) :: {:ok, non_neg_integer()}

  # -- Host collections -------------------------------------------------------

  @typedoc "Key type for a transactional Host collection."
  @type host_key_type :: :string | :int

  @typedoc "A Host collection key: UTF-8 string or safe integer in ±(2^53 - 1)."
  @type host_key :: String.t() | integer()

  @typedoc "Options for `host_scan/4`."
  @type host_scan_opt ::
          {:from, host_key()}
          | {:to, host_key()}
          | {:limit, non_neg_integer()}
          | {:order, :asc | :desc}

  @doc "Declared Host collections and their key types."
  @callback host_collections(state()) :: %{String.t() => host_key_type()}

  @doc "Declares a Host collection with `key_type`."
  @callback host_define_collection(state(), name :: String.t(), host_key_type()) :: :ok

  @doc "Reads `key` from `collection`, distinguishing stored `nil` (`{:ok, nil}`) from `:not_found`."
  @callback host_get(state(), collection :: String.t(), host_key_type(), host_key()) ::
              {:ok, term()} | :not_found

  @doc "Stores JSON-compatible `value` under `key` in `collection`."
  @callback host_put(state(), collection :: String.t(), host_key_type(), host_key(), term()) ::
              :ok

  @doc "Removes `key` from `collection`, if present."
  @callback host_delete(state(), collection :: String.t(), host_key_type(), host_key()) :: :ok

  @doc "Scans entries in `collection`, ordered numerically (`:int`) or by UTF-8 bytes (`:string`)."
  @callback host_scan(state(), collection :: String.t(), host_key_type(), [host_scan_opt()]) ::
              [{host_key(), term()}]

  @doc "Number of entries in `collection`."
  @callback host_count(state(), collection :: String.t(), host_key_type()) :: non_neg_integer()

  # -- Optional Writer authority and custom SQL table callbacks ---------------

  @doc """
  Records a Host-supplied Writer generation during Restore (ADR 0004).
  Backends that persist Writer generations fail with `:authority_required` if
  the supplied generation is not strictly greater than any stored generation.
  """
  @callback set_writer_generation(state(), pos_integer()) :: :ok | {:error, Error.t()}

  @doc "Lists custom SQL table names outside the standard format 2 schema."
  @callback custom_tables(state()) :: [String.t()]

  @doc "Reads all rows from a custom SQL table as maps keyed by column name."
  @callback read_custom_table(state(), table :: String.t()) :: [map()]

  @optional_callbacks [set_writer_generation: 2, custom_tables: 1, read_custom_table: 2]

  @doc """
  Raises the open Store's automatic Entity ID allocation counter to at least
  `min_id`. Delegates to `OdgnEcs.advance_entity_id_floor/2`.
  """
  @spec advance_entity_id_floor(OdgnEcs.t(), non_neg_integer()) :: :ok | {:error, Error.t()}
  defdelegate advance_entity_id_floor(world, min_id), to: OdgnEcs
end
