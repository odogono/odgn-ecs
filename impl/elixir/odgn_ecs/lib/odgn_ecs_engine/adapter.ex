defmodule OdgnEcsEngine.Adapter do
  @moduledoc """
  Script operations used by the engine. The adapter struct holds the World
  in `world`. Its module implements these callbacks. A pending request stays
  with that module until it is answered or abandoned.
  """
  @type result :: {:ok, term()} | {:error, term()}
  @callback deliver(struct(), OdgnEcs.eid(), String.t(), list(), keyword()) :: result()
  @callback request(struct(), OdgnEcs.eid(), String.t(), list(), DateTime.t(), keyword()) ::
              result()
  @callback request_service(struct(), String.t(), String.t(), list(), DateTime.t(), keyword()) ::
              result()
  @callback decide(struct(), OdgnEcs.eid(), String.t(), list(), keyword()) :: result()
  @callback decide_service(struct(), String.t(), String.t(), list(), keyword()) :: result()
  @callback pump_until_idle(struct(), DateTime.t(), keyword()) ::
              {:ok, DateTime.t() | nil} | {:error, term()}
  @callback outcome(term()) :: :waiting | :passed | {:replied | :vetoed | :failed, term()}
  @callback needs_pump?(struct()) :: boolean()

  @doc """
  Optional per-Step lifecycle hooks (`begin_step/1`, `commit_step/1`,
  `rollback_step/1`). When implemented, the engine opens tracking after receipt
  deduplication and before any application sends, commits it once the Store
  commit succeeds (before post-commit callbacks), or rolls it back on a
  recoverable Step failure.

  `commit_step/1` must only clear in-memory Step tracking and return `:ok`;
  if a custom implementation raises, it propagates with the commit preserved
  like other post-commit hooks.

  `rollback_step/1` discards Script work rooted in the failed Step without
  Pumping user code and returns `{:ok, DateTime.t() | nil}` (the surviving
  deadline), `:unchanged` when the Step admitted no Script work, or
  `{:error, reason}` (which marks the engine stopped).
  """
  @callback begin_step(struct()) :: :ok
  @callback commit_step(struct()) :: :ok
  @callback rollback_step(struct()) :: {:ok, DateTime.t() | nil} | :unchanged | {:error, term()}
  @optional_callbacks needs_pump?: 1, begin_step: 1, commit_step: 1, rollback_step: 1
  @callback abandon(term()) :: :ok
  @callback timer_args(String.t()) :: list()
end
