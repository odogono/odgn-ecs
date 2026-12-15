defmodule OdgnEcsEngine.Tables do
  @moduledoc """
  The engine's storage operations, delegated through the World's Store
  backend (ADR 0022): World time, timers (`OdgnEcsEngine.Timers`) and the
  Waiting inputs whose Runs had not ended at the last commit.
  """

  @doc "Ensures the engine's storage is ready."
  def ensure(%OdgnEcs{backend: backend, state: state}), do: backend.engine_ensure(state)

  @doc "World time at the last commit, in milliseconds: 0 for a new World."
  def world_time(%OdgnEcs{backend: backend, state: state}), do: backend.engine_world_time(state)

  def put_world_time(%OdgnEcs{backend: backend, state: state}, ms),
    do: backend.engine_put_world_time(state, ms)

  @doc false
  def insert_waiting(%OdgnEcs{backend: backend, state: state}, actor, input) do
    {:ok, id} = backend.engine_insert_waiting(state, actor, input)
    id
  end

  @doc false
  def delete_waiting(%OdgnEcs{backend: backend, state: state}, id),
    do: backend.engine_delete_waiting(state, id)

  @doc """
  Takes the Waiting inputs left from before a restart, oldest first, as
  `%{actor: eid | nil, input: text}`, and clears them: their Runs ended with
  the process that ran them, so the Host decides what to tell their actors
  (ADR 0014).
  """
  def take_waiting(%OdgnEcs{backend: backend, state: state}),
    do: backend.engine_take_waiting(state)
end
