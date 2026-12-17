defmodule OdgnEcs.Application do
  @moduledoc false

  use Application

  @impl true
  def start(_type, _args) do
    children = [
      OdgnEcs.Mnesia.WriterLock
    ]

    Supervisor.start_link(children, strategy: :one_for_one, name: OdgnEcs.Supervisor)
  end
end
