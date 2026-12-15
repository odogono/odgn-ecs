defmodule OdgnEdl.Record do
  @moduledoc """
  What a Build recorded about a World's EDL, stored through the World's Store
  backend: Lineage, Script owners, Definition names, the values the EDL set on
  each entity, and the EDL's hash. A later Migration compares play against the
  recorded values (ADR 0008).

  A Definition name is an ordinary component, `edl_definition`, so an entity
  stays nothing but its id. When an entity with one is deleted, the backend
  preserves its deleted Definition name so a Migration knows play deleted it
  and doesn't make it again.
  """

  alias OdgnEcs.{Column, Component}

  @definition "edl_definition"

  @type script_owner :: OdgnEcs.Store.script_owner()

  @doc "The component that holds an entity's Definition name."
  @spec definition_component() :: Component.t()
  def definition_component do
    %Component{
      name: @definition,
      columns: [%Column{name: "name", type: :string, optional: false, unique: true}]
    }
  end

  @doc false
  # Ensures the `edl_definition` component and backend EDL storage exist.
  # Returns the World, which then knows the component.
  def ensure(%OdgnEcs{backend: backend, state: state} = world) do
    world = known(world)
    :ok = backend.edl_ensure(state)
    world
  end

  defp known(world) do
    if OdgnEcs.component(world, @definition) do
      world
    else
      {:ok, world} = OdgnEcs.define(world, definition_component())
      world
    end
  end

  # -- Reads ------------------------------------------------------------------

  @doc "Whether the World has been built from an EDL."
  @spec built?(OdgnEcs.t()) :: boolean()
  def built?(world), do: hash(world) != nil

  @doc "The hash of the EDL the World was built from, or `nil`."
  @spec hash(OdgnEcs.t()) :: String.t() | nil
  def hash(%OdgnEcs{backend: backend, state: state}), do: backend.edl_hash(state)

  @doc "The atoms an atom directly extends, in order, or `nil` if there is no such atom."
  @spec atom_lineage(OdgnEcs.t(), String.t()) :: [String.t()] | nil
  def atom_lineage(%OdgnEcs{backend: backend, state: state}, name),
    do: backend.edl_atom_lineage(state, name)

  @doc "The atoms a live entity was built from, in order; empty if none or deleted."
  @spec entity_lineage(OdgnEcs.t(), OdgnEcs.eid()) :: [String.t()]
  def entity_lineage(%OdgnEcs{backend: backend, state: state}, eid),
    do: backend.edl_entity_lineage(state, eid)

  @doc "The live atoms and entities that own a Script, atoms first, in EDL order."
  @spec script_owners(OdgnEcs.t()) :: [script_owner()]
  def script_owners(%OdgnEcs{backend: backend, state: state}),
    do: backend.edl_script_owners(state)

  @doc "Live entities that currently hold a Definition name."
  @spec live_definition_names(OdgnEcs.t()) :: %{String.t() => OdgnEcs.eid()}
  def live_definition_names(%OdgnEcs{} = world) do
    if OdgnEcs.component(world, @definition) do
      world
      |> OdgnEcs.select([@definition], with: [@definition])
      |> Map.new(fn {eid, %{@definition => %{"name" => name}}} -> {name, eid} end)
    else
      %{}
    end
  end

  @doc "Definition names of entities deleted during play, with their historical IDs."
  @spec deleted_definition_names(OdgnEcs.t()) :: %{String.t() => OdgnEcs.eid()}
  def deleted_definition_names(%OdgnEcs{backend: backend, state: state}),
    do: backend.edl_deleted_names(state)

  @doc """
  Each Definition name, with its entity: the entities that have one, and
  those play has deleted, under the id they had.
  """
  @spec definition_names(OdgnEcs.t()) :: %{String.t() => OdgnEcs.eid()}
  def definition_names(world) do
    Map.merge(deleted_definition_names(world), live_definition_names(world))
  end

  @doc "The live entity with a Definition name, or `nil`."
  @spec entity_named(OdgnEcs.t(), String.t()) :: OdgnEcs.eid() | nil
  def entity_named(world, name) do
    if OdgnEcs.component(world, @definition) do
      case OdgnEcs.query(world, where: [{@definition, "name", name}]) do
        [eid] -> eid
        [] -> nil
      end
    end
  end

  @doc """
  The components the EDL last set on a live entity, each normalised as the
  World stores it and encoded as JSON with sorted keys.
  """
  @spec edl_values(OdgnEcs.t(), OdgnEcs.eid()) :: %{String.t() => String.t()}
  def edl_values(%OdgnEcs{} = world, eid) do
    world
    |> edl_value_maps(eid)
    |> Map.new(fn {c, data} -> {c, stable_json(data)} end)
  end

  @doc false
  # Structured normalised values the EDL last set on a live entity
  @spec edl_value_maps(OdgnEcs.t(), OdgnEcs.eid()) :: %{String.t() => map()}
  def edl_value_maps(%OdgnEcs{backend: backend, state: state}, eid),
    do: backend.edl_values(state, eid)

  @doc "Every atom the record knows, by name."
  @spec atom_names(OdgnEcs.t()) :: [String.t()]
  def atom_names(%OdgnEcs{backend: backend, state: state}),
    do: backend.edl_atom_names(state)

  # -- Writes -----------------------------------------------------------------

  @doc false
  def put_entity_lineage(%OdgnEcs{backend: backend, state: state}, eid, bases),
    do: backend.edl_put_entity_lineage(state, eid, bases)

  @doc false
  def replace_atoms(%OdgnEcs{backend: backend, state: state}, atoms),
    do: backend.edl_replace_atoms(state, atoms)

  @doc false
  def sync_entity_scripts(%OdgnEcs{backend: backend, state: state}, entries),
    do: backend.edl_sync_entity_scripts(state, entries)

  @doc false
  # Gives a live entity a Definition name, taking it from any other first
  def put_definition_name(%OdgnEcs{backend: backend, state: state} = world, name, eid) do
    world = known(world)

    for other <- OdgnEcs.query(world, where: [{@definition, "name", name}]),
        other != eid,
        do: :ok = OdgnEcs.remove(world, other, @definition)

    :ok = backend.edl_delete_deleted_name(state, name)
    :ok = OdgnEcs.put(world, eid, @definition, %{"name" => name})
  end

  @doc false
  def rename_deleted_definition_name(%OdgnEcs{backend: backend, state: state}, from, to, eid) do
    :ok = backend.edl_delete_deleted_name(state, from)
    :ok = backend.edl_put_deleted_name(state, to, eid)
  end

  @doc false
  def delete_definition_name(%OdgnEcs{backend: backend, state: state} = world, name) do
    if OdgnEcs.component(world, @definition) do
      for eid <- OdgnEcs.query(world, where: [{@definition, "name", name}]),
          do: :ok = OdgnEcs.remove(world, eid, @definition)
    end

    :ok = backend.edl_delete_deleted_name(state, name)
  end

  @doc false
  # Replaces the values the EDL last set on an entity
  def replace_edl_values(%OdgnEcs{backend: backend, state: state}, eid, values),
    do: backend.edl_replace_values(state, eid, values)

  @doc false
  def put_hash(%OdgnEcs{backend: backend, state: state}, hash),
    do: backend.edl_put_hash(state, hash)

  @doc "JSON with object keys sorted, so key order never counts as a change."
  def stable_json(value), do: value |> sorted() |> IO.iodata_to_binary()

  defp sorted(map) when is_map(map) do
    pairs =
      map
      |> Enum.sort_by(&elem(&1, 0))
      |> Enum.map(fn {k, v} -> [JSON.encode!(to_string(k)), ":", sorted(v)] end)
      |> Enum.intersperse(",")

    ["{", pairs, "}"]
  end

  defp sorted(list) when is_list(list),
    do: ["[", list |> Enum.map(&sorted/1) |> Enum.intersperse(","), "]"]

  defp sorted(v), do: JSON.encode!(v)
end
