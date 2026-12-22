defmodule OdgnEdl do
  @moduledoc """
  The Entity Definition Language: atoms, entities and component definitions
  written as text.

  `parse/1` turns EDL source into `OdgnEdl.Atom`, `OdgnEdl.Entity`, `OdgnEdl.Override` and
  `OdgnEdl.ComponentDef` structs, in source order. Component and property
  names are kept exactly as written, and references are `OdgnEdl.Ref`s, left
  for Composition to check and Build to bind.
  """

  alias OdgnEdl.{Composition, Error, Parser}

  @type value ::
          String.t()
          | number()
          | boolean()
          | nil
          | OdgnEdl.Ref.t()
          | [value()]
          | %{String.t() => value()}
  @type components :: %{String.t() => %{String.t() => value()}}
  @type definition ::
          OdgnEdl.Atom.t() | OdgnEdl.Entity.t() | OdgnEdl.Override.t() | OdgnEdl.ComponentDef.t()

  @doc "Parses EDL source into its definitions."
  @spec parse(String.t()) :: {:ok, [definition()]} | {:error, Error.t()}
  def parse(source) when is_binary(source), do: parse_source(source, nil)

  @doc false
  def parse_source(source, file) do
    furthest = :atomics.new(1, [])

    context =
      if file,
        do: %{source: source, file: file, furthest: furthest},
        else: %{furthest: furthest}

    case Parser.edl(source, context: context) do
      {:ok, definitions, "", _, _, _} ->
        {:ok, definitions}

      {:error, _reason, _rest, _, _line_info, offset} ->
        best = max(offset, :atomics.get(furthest, 1))
        {line, column, line_text} = line_and_column(source, best)
        rest = binary_part(source, best, byte_size(source) - best)
        near = rest |> String.split(~r/\r?\n/, parts: 2) |> hd() |> String.trim()
        location = %{source: file || "<input>", line: line, column: column}

        if line_text |> String.trim() |> String.starts_with?("!") do
          Error.collect([
            Error.at(
              :command,
              "EDL has no commands, at line #{line}: #{String.trim(line_text)}\nwrite the value inline on the entity or atom instead",
              location
            )
          ])
        else
          detail = if near == "", do: "unexpected end of input", else: near

          Error.collect([
            Error.at(
              :syntax,
              "EDL syntax error at line #{line}, column #{column}: #{detail}",
              location
            )
          ])
        end
    end
  end

  defp line_and_column(source, offset) do
    prefix = binary_part(source, 0, offset)
    prefix_lines = String.split(prefix, ~r/\r?\n/)
    line = length(prefix_lines)
    col_prefix = List.last(prefix_lines)
    column = length(String.to_charlist(col_prefix)) + 1

    rest = binary_part(source, offset, byte_size(source) - offset)
    col_suffix = rest |> String.split(~r/\r?\n/, parts: 2) |> hd()
    {line, column, col_prefix <> col_suffix}
  end

  @doc "Parses EDL source, raising `OdgnEdl.Error` if it is invalid."
  @spec parse!(String.t()) :: [definition()]
  def parse!(source) do
    case parse(source) do
      {:ok, definitions} -> definitions
      {:error, error} -> raise error
    end
  end

  @doc """
  Parses EDL source and reads in the files its `include` lines name (ADR
  0025). Returns the definitions and the source the World's EDL hash is
  taken from: the EDL's own source, followed by each included file's.

    * `:path` - the `.edl` file's path, which relative includes resolve
      against.
    * `:roots` - named roots, `%{"mua-scripts" => dir}`, for includes
      written as `"mua-scripts:edl/base.edl"`.
  """
  @spec read(String.t(), keyword()) :: {:ok, [definition()], String.t()} | {:error, Error.t()}
  def read(source, opts \\ []) do
    with {:ok, definitions} <- parse_source(source, opts[:path] || "<input>"),
         do: OdgnEdl.Includes.expand(definitions, source, opts)
  end

  @doc """
  Compose EDL without a World. The immutable result can be inspected and passed
  to build/3 or migrate/3 without reading the source files again.
  """
  @spec compose(String.t(), keyword()) :: {:ok, Composition.t()} | {:error, Error.t()}
  def compose(text, opts \\ []) do
    with {:ok, nodes, source} <- read(text, opts), do: Composition.new(nodes, source, opts[:path])
  end

  defp prepared(%Composition{} = result, _opts), do: {:ok, result}
  defp prepared(text, opts), do: compose(text, opts)

  # -- Build ------------------------------------------------------------------

  @doc """
  Builds an empty World from EDL: defines its components, makes its entities
  and records what the EDL set. It runs in one savepoint, so on an error
  nothing changes. Like every change, it is durable once the caller commits
  (or, outside a transaction, as soon as it returns).

  `:path` is the `.edl` file's path, which `script { src: }` values and
  relative includes are resolved against; `:roots` names include roots, as
  for `read/2`.
  """
  @spec build(OdgnEcs.t(), String.t() | Composition.t(), keyword()) ::
          {:ok, OdgnEcs.t()} | {:error, Error.t()}
  def build(%OdgnEcs{} = world, source, opts \\ []) do
    with {:ok, result} <- prepared(source, opts) do
      OdgnEdl.Build.run(world, result, opts)
    end
  end

  @doc """
  Brings a World built from an EDL up to date with a changed one, keeping
  its players, Play state and time (Hero World ADR 0005, 0006, 0008). Returns the World
  and an `OdgnEdl.Plan` of what changed.

  - A component still as the EDL last set it gets the EDL's new value; one
    play changed since is kept, and listed in the plan's `kept`.
  - A static component the EDL no longer sets is removed; a Play state one
    stays.
  - `entity b was a` renames `a`, keeping its id and state.
  - Entities the EDL doesn't name, such as those made in play, are never
    touched, and neither is anything outside the ECS.

  It runs in one savepoint, so on an error nothing changes. Options:

    * `:path`, `:roots` - as for `build/3`.
    * `:dry_run` - work out the plan, then roll everything back.
    * `:prune` - a function called with each entity whose Definition name is
      gone from the EDL, to take it out of play; its Definition name is then
      forgotten. Without it such entities are only listed.
    * `:finish` - a function of the migrated World and the plan, run inside
      the savepoint before it is kept (or, on a dry run, rolled back), for a
      caller's own changes and checks. Returning `{:error, reason}` rolls the
      Migration back and returns a `:check_failed` error.
  """
  @spec migrate(OdgnEcs.t(), String.t() | Composition.t(), keyword()) ::
          {:ok, OdgnEcs.t(), OdgnEdl.Plan.t()} | {:error, Error.t()}
  def migrate(%OdgnEcs{} = world, source, opts \\ []) do
    with {:ok, result} <- prepared(source, opts) do
      OdgnEdl.Migrate.run(world, result, Keyword.delete(opts, :build))
    end
  end

  defp source_hash(%Composition{hash: hash}, _opts), do: {:ok, hash}

  defp source_hash(text, opts) do
    with {:ok, _, source} <- read(text, opts), do: {:ok, OdgnEdl.Migrate.hash(source)}
  end

  @doc """
  Whether `source`, with the files it includes, differs from the EDL the
  World was built or last migrated from. Takes the options of `read/2`.
  """
  @spec changed?(OdgnEcs.t(), String.t() | Composition.t(), keyword()) :: boolean()
  def changed?(%OdgnEcs{} = world, source, opts \\ []) do
    case source_hash(source, opts) do
      {:ok, hash} -> OdgnEdl.Record.hash(world) != hash
      {:error, _} -> true
    end
  end

  @doc """
  Builds the World from EDL if it is empty, or resumes it if it was built or
  last migrated from this same EDL: a World is built once, then resumed
  (Hero World ADR 0004). A World whose EDL has changed needs `migrate/3` first, so this
  is a `:migration_needed` error.
  """
  @spec load(OdgnEcs.t(), String.t() | Composition.t(), keyword()) ::
          {:ok, OdgnEcs.t(), :built | :resumed} | {:error, Error.t()}
  def load(%OdgnEcs{} = world, source, opts \\ []) do
    case OdgnEdl.Record.hash(world) do
      nil ->
        with {:ok, world} <- build(world, source, opts), do: {:ok, world, :built}

      hash ->
        with {:ok, current} <- source_hash(source, opts) do
          if hash == current do
            {:ok, world, :resumed}
          else
            {:error,
             Error.new(
               :migration_needed,
               "The EDL has changed since this World was built; it needs a Migration"
             )}
          end
        end
    end
  end

  @doc """
  The components EDL keeps in a World: `edl_definition`, which holds an
  entity's Definition name. A host defines them when it opens a World, so
  its World struct knows them.
  """
  def components, do: [OdgnEdl.Record.definition_component()]

  defdelegate built?(world), to: OdgnEdl.Record
  defdelegate atom_lineage(world, name), to: OdgnEdl.Record
  defdelegate entity_lineage(world, eid), to: OdgnEdl.Record
  defdelegate script_owners(world), to: OdgnEdl.Record
  defdelegate definition_names(world), to: OdgnEdl.Record
  defdelegate entity_named(world, name), to: OdgnEdl.Record
end
