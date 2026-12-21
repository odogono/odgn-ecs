defmodule OdgnEcsTalk.Timers do
  @moduledoc "The NorthTalk timer Capability and encoding of timer arguments."

  alias NorthTalk.Capability
  alias OdgnEcsEngine.Timers
  alias OdgnEcsTalk.Values

  @doc "Schedules a timer with NorthTalk Values as arguments."
  def schedule(world, timer) do
    Timers.schedule(world, Map.update(timer, :args, "[]", &Values.encode/1))
  end

  @doc """
  The `timer` Capability, for `OdgnEcsTalk.start/2`'s `:capabilities`:
  `schedule name, at, message, args` and `cancel name`, for the entity the
  Run was delivered to.
  """
  def capability(%OdgnEcsTalk{world: world} = talk) do
    Capability.from_functions(
      "timer",
      %{
        "schedule" =>
          {[
             args: ["text", "any", "text", "any"],
             cost: 1,
             mode: :fire_and_forget,
             segment_bound: true
           ],
           fn [name, at, message, args], call ->
             with {:ok, owner} <- owner(talk, call),
                  {:ok, at_us} <- instant_us(at) do
               :ok =
                 schedule(world, %{
                   owner: owner,
                   script: OdgnEcsTalk.script_name(talk, call.script),
                   name: name,
                   at: at_us,
                   message: message,
                   args: args || []
                 })

               :noreply
             end
           end},
        "cancel" =>
          {[args: ["text"], cost: 1, mode: :fire_and_forget, segment_bound: true],
           fn [name], call ->
             with {:ok, owner} <- owner(talk, call) do
               :ok = Timers.cancel(world, owner, OdgnEcsTalk.script_name(talk, call.script), name)
               :noreply
             end
           end}
      },
      coordinator: fn _ -> talk.segment_coordinator end
    )
  end

  # A timer a Run sets belongs to the entity its Delivery went to
  defp owner(talk, call) do
    case OdgnEcsTalk.delivery(talk, call) do
      %{receiver: eid} when eid != nil ->
        OdgnEcsTalk.require_current(talk, eid)

      _ ->
        {:error, %{code: "invalid value", message: "A timer needs a Run delivered to an entity"}}
    end
  end

  defp instant_us(%NorthTalk.Instant{unix_us: us}), do: check_instant_us(us)
  defp instant_us(%DateTime{} = dt), do: check_instant_us(DateTime.to_unix(dt, :microsecond))

  defp instant_us(other),
    do: {:error, %{code: "invalid value", message: "#{inspect(other)} is not an Instant"}}

  defp check_instant_us(us) do
    if us >= OdgnEcsEngine.Tables.min_timer_at() and us <= OdgnEcsEngine.Tables.max_timer_at() do
      {:ok, us}
    else
      {:error,
       %{code: "invalid value", message: "Timer instant #{us} is outside the supported range"}}
    end
  end
end
