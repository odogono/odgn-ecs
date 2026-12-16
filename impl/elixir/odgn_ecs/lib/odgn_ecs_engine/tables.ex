defmodule OdgnEcsEngine.Tables do
  @moduledoc """
  The engine's storage operations, delegated through the World's Store
  backend (Hero World ADR 0022): World time, timers (`OdgnEcsEngine.Timers`), the
  Waiting inputs whose Runs had not ended at the last commit, and committed
  Step receipts (ADR 0004).
  """

  alias OdgnEcs.Error

  @max_safe_int 9_007_199_254_740_991
  @min_safe_int -9_007_199_254_740_991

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
  (Hero World ADR 0014).
  """
  def take_waiting(%OdgnEcs{backend: backend, state: state}),
    do: backend.engine_take_waiting(state)

  @doc false
  def check_idempotency_key(key) when is_binary(key) and byte_size(key) > 0 do
    if String.valid?(key) do
      :ok
    else
      {:error,
       Error.new(:invalid_value, "Step idempotency key must be a non-empty valid UTF-8 string.")}
    end
  end

  def check_idempotency_key(_key) do
    {:error,
     Error.new(:invalid_value, "Step idempotency key must be a non-empty valid UTF-8 string.")}
  end

  @doc "Reads a committed Step receipt by Idempotency key, or `:not_found`."
  def get_receipt(%OdgnEcs{backend: backend, state: state}, key) do
    with :ok <- check_idempotency_key(key) do
      backend.engine_get_receipt(state, key)
    end
  end

  @doc "Lists all committed Step receipts in the World, ordered by key ascending."
  def list_receipts(%OdgnEcs{backend: backend, state: state}),
    do: backend.engine_list_receipts(state)

  @doc false
  def put_receipt(%OdgnEcs{backend: backend, state: state}, receipt),
    do: backend.engine_put_receipt(state, receipt)

  @doc """
  Explicitly prunes committed Step receipts from the World and returns
  `{:ok, count}`. Options: `:keys` (list of Idempotency keys) and
  `:before_world_time` (safe integer ms).
  """
  def prune_receipts(%OdgnEcs{backend: backend, state: state}, opts \\ []) do
    with :ok <- check_prune_opts(opts) do
      backend.engine_prune_receipts(state, opts)
    end
  end

  defp check_prune_opts(opts) do
    Enum.reduce_while(opts, :ok, fn
      {:keys, keys}, :ok when is_list(keys) ->
        case Enum.reduce_while(keys, :ok, fn k, :ok ->
               case check_idempotency_key(k) do
                 :ok -> {:cont, :ok}
                 err -> {:halt, err}
               end
             end) do
          :ok -> {:cont, :ok}
          err -> {:halt, err}
        end

      {:keys, _}, :ok ->
        {:halt, {:error, Error.new(:invalid_value, "prune_receipts :keys must be a list.")}}

      {:before_world_time, ms}, :ok
      when is_integer(ms) and ms >= @min_safe_int and ms <= @max_safe_int ->
        {:cont, :ok}

      {:before_world_time, _}, :ok ->
        {:halt,
         {:error,
          Error.new(:invalid_value, "prune_receipts :before_world_time must be a safe integer.")}}

      {opt, _}, :ok ->
        {:halt,
         {:error, Error.new(:invalid_value, "Unknown prune_receipts option #{inspect(opt)}.")}}
    end)
  end
end
