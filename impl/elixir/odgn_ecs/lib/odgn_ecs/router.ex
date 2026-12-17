defmodule OdgnEcs.Router do
  @moduledoc """
  Explicit, Host-controlled placement and routing for independent Worlds across
  processes and OTP nodes (ADR 0004).

  A Router maps canonical lowercase UUID **World IDs** to their active
  **Writer** targets without encoding node names in World IDs or introducing
  automatic placement or cluster gossip. Like `OdgnEcs` and `OdgnEcsEngine`, a
  Router is a plain immutable struct that the Host can store in a process,
  ETS, or `:persistent_term`.

  By default, targets are standard OTP `GenServer.server()` values (such as
  `{WriterName, node}`, a `pid`, a registered atom, or `{:via, ...}`) or
  1-arity functions. Pass `dispatch: fn target, request, timeout -> ... end`
  to `new/1` to use a custom transport.
  """

  alias OdgnEcs.{Error, Format}

  defstruct placements: %{}, dispatch: nil

  @type target :: GenServer.server() | (term() -> term()) | term()
  @type dispatcher :: (target(), term(), timeout() -> term())
  @type t :: %__MODULE__{
          placements: %{String.t() => target()},
          dispatch: dispatcher() | nil
        }

  @doc """
  Creates a new Router.

  Options:

    * `:placements` - optional map or enumerable of `{world_id, target}` entries
    * `:dispatch` - optional 3-arity function `(target, request, timeout -> term())`
      overriding the default `GenServer.call/3` / 1-arity function dispatch
  """
  @spec new(keyword()) :: t()
  def new(opts \\ []) when is_list(opts) do
    dispatch = Keyword.get(opts, :dispatch)

    if dispatch != nil and not is_function(dispatch, 3) do
      raise ArgumentError, "Router :dispatch must be a 3-arity function or nil."
    end

    router = %__MODULE__{dispatch: dispatch}

    case Keyword.get(opts, :placements) do
      nil ->
        router

      entries ->
        Enum.reduce(entries, router, fn {world_id, target}, acc ->
          case place(acc, world_id, target) do
            {:ok, next} -> next
            {:error, %Error{} = err} -> raise err
          end
        end)
    end
  end

  @doc """
  Places `world_id` at `target`.

  Normalises `world_id` as a canonical lowercase UUID (`:invalid_value` if
  malformed). Refuses to overwrite an existing placement with `:already_placed`
  unless `replace: true` is passed.
  """
  @spec place(t(), String.t(), target(), keyword()) :: {:ok, t()} | {:error, Error.t()}
  def place(%__MODULE__{} = router, world_id, target, opts \\ []) when is_list(opts) do
    with {:ok, normalized_id} <- Format.normalise_world_id(world_id),
         {:ok, replace?} <- validate_replace(Keyword.get(opts, :replace, false)),
         :ok <- validate_target(router.dispatch, target) do
      if Map.has_key?(router.placements, normalized_id) and not replace? do
        {:error,
         Error.new(
           :already_placed,
           "World '#{normalized_id}' is already placed. Pass replace: true to update its placement."
         )}
      else
        {:ok, %{router | placements: Map.put(router.placements, normalized_id, target)}}
      end
    end
  end

  @doc """
  Removes any placement for `world_id`. Idempotent when `world_id` is not placed.
  """
  @spec unplace(t(), String.t()) :: {:ok, t()} | {:error, Error.t()}
  def unplace(%__MODULE__{} = router, world_id) do
    with {:ok, normalized_id} <- Format.normalise_world_id(world_id) do
      {:ok, %{router | placements: Map.delete(router.placements, normalized_id)}}
    end
  end

  @doc """
  Looks up the Writer target placed for `world_id`, or returns `:unplaced_world`.
  """
  @spec locate(t(), String.t()) :: {:ok, target()} | {:error, Error.t()}
  def locate(%__MODULE__{} = router, world_id) do
    with {:ok, normalized_id} <- Format.normalise_world_id(world_id) do
      do_locate(router, normalized_id)
    end
  end

  @doc "Returns the map of canonical `world_id => target` placements."
  @spec placements(t()) :: %{String.t() => target()}
  def placements(%__MODULE__{placements: placements}), do: placements

  @doc "Returns all placed canonical World IDs, sorted ascending."
  @spec worlds(t()) :: [String.t()]
  def worlds(%__MODULE__{placements: placements}), do: placements |> Map.keys() |> Enum.sort()

  @doc """
  Routes `request` to the Writer placed for `world_id`.

  Returns `{:error, %OdgnEcs.Error{kind: :invalid_value | :unplaced_world | :writer_unreachable | :writer_timeout}}`
  when the World ID is invalid, unplaced, the target Writer/node cannot be
  reached, or the call times out (in which case a Step may still commit on the
  Writer, so the caller should retry with the same Idempotency key). Application
  errors raised inside the Writer propagate unchanged.
  """
  @spec call(t(), String.t(), term(), timeout()) :: term()
  def call(%__MODULE__{} = router, world_id, request, timeout \\ 5_000) do
    with :ok <- validate_timeout(timeout),
         {:ok, normalized_id} <- Format.normalise_world_id(world_id),
         {:ok, target} <- do_locate(router, normalized_id) do
      dispatch_request(router.dispatch, normalized_id, target, request, timeout)
    end
  end

  # -- Helpers ----------------------------------------------------------------

  defp do_locate(%__MODULE__{placements: placements}, normalized_id) do
    case Map.fetch(placements, normalized_id) do
      {:ok, target} ->
        {:ok, target}

      :error ->
        {:error,
         Error.new(:unplaced_world, "World '#{normalized_id}' has no placement in this router.")}
    end
  end

  defp dispatch_request(dispatch, _world_id, target, request, timeout)
       when is_function(dispatch, 3) do
    dispatch.(target, request, timeout)
  end

  defp dispatch_request(nil, _world_id, target, request, _timeout)
       when is_function(target, 1) do
    target.(request)
  end

  defp dispatch_request(nil, world_id, target, request, timeout) do
    try do
      GenServer.call(target, request, timeout)
    catch
      :exit, {:noproc, _} ->
        unreachable(world_id, target, :noproc)

      :exit, {{:nodedown, node}, _} ->
        unreachable(world_id, target, {:nodedown, node})

      :exit, {:timeout, _} ->
        {:error,
         Error.new(
           :writer_timeout,
           "Writer #{inspect(target)} for World '#{world_id}' timed out; Step outcome is unknown (retry with the same Idempotency key)."
         )}

      :exit, {:normal, _} ->
        unreachable(world_id, target, :normal)

      :exit, {:shutdown, _} ->
        unreachable(world_id, target, :shutdown)

      :exit, {{:shutdown, reason}, _} ->
        unreachable(world_id, target, {:shutdown, reason})

      :exit, {:killed, _} ->
        unreachable(world_id, target, :killed)
    end
  end

  defp unreachable(world_id, target, reason) do
    {:error,
     Error.new(
       :writer_unreachable,
       "Writer #{inspect(target)} for World '#{world_id}' is unreachable: #{inspect(reason)}."
     )}
  end

  defp validate_replace(val) when is_boolean(val), do: {:ok, val}

  defp validate_replace(other),
    do:
      {:error,
       Error.new(:invalid_value, "Router :replace must be a boolean, got #{inspect(other)}.")}

  defp validate_timeout(:infinity), do: :ok
  defp validate_timeout(ms) when is_integer(ms) and ms >= 0, do: :ok

  defp validate_timeout(other),
    do:
      {:error,
       Error.new(
         :invalid_value,
         "Router timeout must be :infinity or a non-negative integer, got #{inspect(other)}."
       )}

  defp validate_target(dispatch, nil) when is_function(dispatch, 3),
    do: {:error, Error.new(:invalid_value, "Router target cannot be nil.")}

  defp validate_target(dispatch, _target) when is_function(dispatch, 3), do: :ok

  defp validate_target(nil, target) when is_pid(target), do: :ok
  defp validate_target(nil, target) when is_function(target, 1), do: :ok

  defp validate_target(nil, target)
       when is_atom(target) and target not in [nil, true, false],
       do: :ok

  defp validate_target(nil, {name, node})
       when is_atom(name) and name not in [nil, true, false] and
              is_atom(node) and node not in [nil, true, false],
       do: :ok

  defp validate_target(nil, {:via, mod, _term})
       when is_atom(mod) and mod not in [nil, true, false],
       do: :ok

  defp validate_target(nil, {:global, _term}), do: :ok

  defp validate_target(nil, other) do
    {:error,
     Error.new(
       :invalid_value,
       "Router target must be a GenServer server reference or 1-arity function, got #{inspect(other)}."
     )}
  end
end
