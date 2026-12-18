defmodule OdgnEdl.Build do
  @moduledoc false
  # A Build: the Migration of an empty World (Hero World ADR 0007), which also makes the
  # EDL's anonymous entities.

  alias OdgnEdl.{Error, Migrate, Record}

  def run(%OdgnEcs{} = world, result, opts) do
    if Record.built?(world) do
      {:error,
       Error.new(
         :already_built,
         "This World has already been built from an EDL; a changed EDL needs a Migration"
       )}
    else
      with {:ok, world, _plan} <-
             Migrate.run(world, result, Keyword.put(opts, :build, true)) do
        # Only remember a committed Build on this opening. The stored EDL
        # hash can belong to a later Migration.
        evidence =
          unless opts[:dry_run] || world.backend.in_transaction?(world.state) do
            %{hash: result.hash, anonymous: Enum.any?(result.entities, &is_nil(&1.name))}
          end

        {:ok, %{world | edl_build: evidence}}
      end
    end
  end

  @doc false
  def hash(source), do: Migrate.hash(source)
end
