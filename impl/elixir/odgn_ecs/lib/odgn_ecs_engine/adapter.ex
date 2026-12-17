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
  @optional_callbacks needs_pump?: 1
  @callback abandon(term()) :: :ok
  @callback timer_args(String.t()) :: list()
end
