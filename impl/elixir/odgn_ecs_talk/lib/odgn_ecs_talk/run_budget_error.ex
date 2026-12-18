defmodule OdgnEcsTalk.RunBudgetError do
  @moduledoc """
  Structured error returned when budgeted Script execution faults or exhausts
  its shared Run budget.
  """

  @type reason ::
          :budget_fuel_exhausted
          | :budget_host_sends_exhausted
          | :errored
          | :limit_fault
          | :effect_failed
          | :dropped
          | :host_error
          | :stop

  defexception [
    :reason,
    :script,
    :delivery,
    :message_name,
    :detail,
    :message,
    scripts_ran: [],
    recent_sends: [],
    fuel_used: 0
  ]

  @type t :: %__MODULE__{
          reason: reason(),
          script: String.t() | nil,
          delivery: String.t() | nil,
          message_name: String.t() | nil,
          detail: String.t() | nil,
          message: String.t(),
          scripts_ran: [String.t()],
          recent_sends: [String.t()],
          fuel_used: non_neg_integer()
        }

  @spec new(keyword() | map()) :: t()
  def new(attrs) do
    attrs = Enum.into(attrs, %{})
    reason = Map.fetch!(attrs, :reason)
    script = Map.get(attrs, :script)
    delivery = Map.get(attrs, :delivery)
    detail = Map.get(attrs, :detail)

    parts =
      [Atom.to_string(reason)]
      |> maybe_add(script && "script=#{script}")
      |> maybe_add(delivery && "delivery=#{delivery}")
      |> maybe_add(detail)

    %__MODULE__{
      reason: reason,
      script: script,
      delivery: delivery,
      message_name: Map.get(attrs, :message_name),
      detail: detail,
      message: "Run budget fault (#{Enum.join(parts, ", ")})",
      scripts_ran: Map.get(attrs, :scripts_ran, []),
      recent_sends: Map.get(attrs, :recent_sends, []),
      fuel_used: Map.get(attrs, :fuel_used, 0)
    }
  end

  defp maybe_add(parts, nil), do: parts
  defp maybe_add(parts, item), do: parts ++ [to_string(item)]
end
