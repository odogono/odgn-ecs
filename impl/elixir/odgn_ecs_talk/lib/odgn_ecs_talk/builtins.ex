defmodule OdgnEcsTalk.Builtins do
  @moduledoc false
  # Shared by runtime bindings and Host Manifest declarations.
  def entity, do: "entity"
  def atom, do: "atom"
  def world_access, do: [:full, :read_only, :none]
  def property_cost, do: 1
  def element_cost, do: 2
  def clock_now, do: [cost: 1, ask: "for"]
end
