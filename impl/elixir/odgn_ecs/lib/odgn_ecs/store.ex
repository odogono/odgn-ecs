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
      and every op valid; `:in` always has a list.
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

  @doc "Makes an entity, with an id one more than the largest."
  @callback create(state()) :: {:ok, eid()}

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

  @doc "When each System last ran."
  @callback system_runs(state()) :: %{String.t() => integer()}

  @doc "Records that the System ran at `at`."
  @callback record_system_run(state(), name :: String.t(), at :: integer()) :: :ok
end
