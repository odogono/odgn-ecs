defmodule OdgnEcsEngine.Step do
  @moduledoc """
  A Step's handle holds the World, its optional Script adapter (`talk`,
  or `nil` without an adapter), and World time (`now`, in milliseconds).
  Pass it to `OdgnEcsEngine.deliver/2`, `OdgnEcsEngine.ask/4` and
  `OdgnEcsEngine.pump/1`. It is good only for the Step it was given in.
  """
  @enforce_keys [:world, :talk, :now]
  defstruct [:world, :talk, :now, :table, :between]

  @type t :: %__MODULE__{world: OdgnEcs.t(), talk: struct() | nil, now: integer()}
end
