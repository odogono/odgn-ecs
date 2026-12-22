defmodule OdgnEdl.Migrate do
  @moduledoc false
  # A Migration: bringing a World up to date with a changed EDL while keeping
  # its players, Play state and time (Hero World ADR 0005, 0006, 0008), ported from
  # impl/ts/ecs/src/edl/migrate.ts. A Build is the Migration of an empty
  # World (Hero World ADR 0007), which also makes the EDL's anonymous entities.
  #
  # It runs in one savepoint: an error, a failed `:finish`, or a dry run
  # rolls it back, so the World is left as it was.

  alias OdgnEdl.{ComponentDef, Entity, Error, Plan, Record, References}
  alias OdgnEcs.{Column, Component}

  @script "script"
  @savepoint "odgn_edl_migrate"

  def run(%OdgnEcs{} = world, composition, opts) do
    world = Record.ensure(world)
    :ok = OdgnEcs.savepoint(world, @savepoint)

    result =
      try do
        {migrated, plan} = migrate(world, composition, opts)

        case finish(opts[:finish], migrated, plan) do
          :ok -> {:ok, migrated, plan}
          {:error, %Error{}} = error -> error
          {:error, reason} -> {:error, Error.new(:check_failed, to_string(reason))}
        end
      rescue
        e in OdgnEcs.Error ->
          {:error, Error.new(:ecs, e.message)}

        e ->
          :ok = OdgnEcs.rollback_to(world, @savepoint)
          reraise e, __STACKTRACE__
      catch
        {:edl_error, %Error{} = error} -> {:error, error}
      end

    case result do
      {:ok, migrated, plan} ->
        if opts[:dry_run] do
          :ok = OdgnEcs.rollback_to(world, @savepoint)
          {:ok, world, plan}
        else
          :ok = OdgnEcs.release(world, @savepoint)
          {:ok, migrated, plan}
        end

      error ->
        :ok = OdgnEcs.rollback_to(world, @savepoint)
        error
    end
  end

  defp finish(nil, _world, _plan), do: :ok
  defp finish(fun, world, plan), do: fun.(world, plan)

  @doc false
  def hash(source), do: :crypto.hash(:sha256, source) |> Base.encode16(case: :lower)

  defp migrate(world, composition, opts) do
    build? = Keyword.get(opts, :build, false)
    %{path: path, definitions: defs, atoms: atoms, entities: entities} = composition
    atom_map = Map.new(atoms, &{&1.name, &1})
    named = Enum.filter(entities, & &1.name)
    edl_names = MapSet.new(named, & &1.name)

    plan = %Plan{atoms: plan_atoms(world, atoms, atom_map)}

    # Match each EDL entity to the live entity it made, or its deleted name
    {live_names, deleted_names, existing, renamed_deleted, plan} =
      Enum.reduce(
        named,
        {Record.live_definition_names(world), Record.deleted_definition_names(world), %{},
         MapSet.new(), plan},
        fn %Entity{name: name, was: was},
           {live_names, deleted_names, existing, renamed_deleted, plan} ->
          live_eid = Map.get(live_names, name)
          deleted_eid = if live_eid == nil, do: Map.get(deleted_names, name)

          {live_eid, deleted_eid, live_names, deleted_names, renamed_deleted, plan} =
            if live_eid == nil and deleted_eid == nil and is_binary(was) do
              if MapSet.member?(edl_names, was),
                do:
                  fail(
                    :invalid_rename,
                    "'#{name}' was '#{was}', but the EDL still defines '#{was}'"
                  )

              case Map.fetch(live_names, was) do
                {:ok, eid} ->
                  renamed = %{eid: eid, from: was, to: name}

                  {eid, nil, live_names |> Map.delete(was) |> Map.put(name, eid), deleted_names,
                   renamed_deleted, %{plan | renamed: plan.renamed ++ [renamed]}}

                :error ->
                  case Map.fetch(deleted_names, was) do
                    {:ok, eid} ->
                      renamed = %{eid: eid, from: was, to: name}

                      {nil, eid, live_names,
                       deleted_names |> Map.delete(was) |> Map.put(name, eid),
                       MapSet.put(renamed_deleted, name),
                       %{plan | renamed: plan.renamed ++ [renamed]}}

                    :error ->
                      {nil, nil, live_names, deleted_names, renamed_deleted, plan}
                  end
              end
            else
              {live_eid, deleted_eid, live_names, deleted_names, renamed_deleted, plan}
            end

          cond do
            live_eid != nil ->
              {live_names, deleted_names, Map.put(existing, name, live_eid), renamed_deleted,
               plan}

            deleted_eid != nil ->
              {live_names, deleted_names, existing, renamed_deleted,
               %{plan | missing: plan.missing ++ [%{eid: deleted_eid, name: name}]}}

            true ->
              {live_names, deleted_names, existing, renamed_deleted,
               %{plan | created: plan.created ++ [name]}}
          end
        end
      )

    gone =
      deleted_names
      |> Map.merge(live_names)
      |> Enum.sort_by(&elem(&1, 1))
      |> Enum.reject(fn {name, _} -> MapSet.member?(edl_names, name) end)
      |> Enum.map(fn {name, eid} -> %{eid: eid, name: name} end)

    plan = %{plan | gone: gone}
    to_create = MapSet.new(plan.created)

    case References.check_live(entities, plan.missing, build?) do
      :ok -> :ok
      {:error, error} -> throw({:edl_error, error})
    end

    world = Enum.reduce(defs, world, &define(&2, &1))

    # Make every new entity first, in EDL order, so references can point
    # forwards; a Build numbers them in that order
    ids =
      Enum.map(entities, fn %Entity{name: name} ->
        cond do
          name != nil and Map.has_key?(existing, name) ->
            {:existing, existing[name]}

          (name != nil and MapSet.member?(to_create, name)) or (name == nil and build?) ->
            {:created, create(world)}

          true ->
            {:skip, nil}
        end
      end)

    by_name =
      for {%Entity{name: name}, {_, id}} <- Enum.zip(entities, ids),
          name != nil,
          into: %{},
          do: {name, id}

    plan =
      entities
      |> Enum.zip(ids)
      |> Enum.reduce(plan, fn {entity, {how, eid}}, plan ->
        case how do
          :skip ->
            plan

          :created ->
            desired = References.bind(entity.components, by_name)
            for {name, data} <- desired, do: ecs!(OdgnEcs.put(world, eid, name, data))
            Record.put_entity_lineage(world, eid, entity.extends)
            if entity.name, do: Record.put_definition_name(world, entity.name, eid)
            record_values(world, entity, eid, desired)
            plan

          :existing ->
            desired = References.bind(entity.components, by_name)
            plan = update(world, entity, eid, desired, plan)
            record_values(world, entity, eid, desired)
            plan
        end
      end)

    for %{eid: eid, from: from, to: to} <- plan.renamed do
      if MapSet.member?(renamed_deleted, to) do
        Record.rename_deleted_definition_name(world, from, to, eid)
      else
        Record.delete_definition_name(world, from)
        Record.put_definition_name(world, to, eid)
      end
    end

    # Atoms' Lineage and Script owners are rewritten in EDL declaration order
    Record.replace_atoms(
      world,
      Enum.map(atoms, fn atom ->
        %{name: atom.name, bases: atom.extends, src: script_src(atom.own, path)}
      end)
    )

    # Entity Script owners follow EDL declaration order, keeping surviving
    # unmentioned entity owners in their previous relative order
    script_entries =
      for {entity, {how, eid}} <- Enum.zip(entities, ids),
          how in [:created, :existing],
          do: {eid, script_src(entity.own, path)}

    Record.sync_entity_scripts(world, script_entries)

    plan =
      case opts[:prune] do
        prune when is_function(prune, 1) and gone != [] ->
          for %{eid: eid, name: name} <- gone do
            # Recheck live ownership before each callback (e.g. deleted in play
            # or cascade-deleted by an earlier prune callback)
            if Record.entity_named(world, name) == eid do
              prune.(eid)
            end

            Record.delete_definition_name(world, name)
          end

          %{plan | pruned: true}

        _ ->
          plan
      end

    Record.put_hash(world, composition.hash)
    {world, plan}
  end

  defp create(world) do
    case OdgnEcs.create(world) do
      {:ok, eid} -> eid
      {:error, error} -> fail(:ecs, error.message)
    end
  end

  # What the EDL now sets is what later Migrations compare play against
  defp record_values(_world, %Entity{name: nil}, _eid, _desired), do: :ok

  defp record_values(world, _entity, eid, desired) do
    values =
      for {name, data} <- desired, into: %{} do
        {name, normalise!(world, name, data)}
      end

    Record.replace_edl_values(world, eid, values)
  end

  defp plan_atoms(world, atoms, atom_map) do
    recorded = Record.atom_names(world)

    %{
      added: for(a <- atoms, Record.atom_lineage(world, a.name) == nil, do: a.name),
      changed:
        for(
          a <- atoms,
          (lineage = Record.atom_lineage(world, a.name)) != nil,
          lineage != a.extends,
          do: a.name
        ),
      removed: for(name <- recorded, not Map.has_key?(atom_map, name), do: name)
    }
  end

  # One entity already in the World: each component the EDL now sets is
  # set where the World still holds what the EDL last set it to; one changed
  # since is kept and reported. Without a saved value, static components are
  # set and Play state is kept. Static components the EDL no longer sets are
  # removed; Play state ones stay.
  defp update(world, %Entity{name: name} = entity, eid, desired, plan) do
    current = OdgnEcs.components(world, eid)
    last_set = Record.edl_value_maps(world, eid)

    {added, changed, kept} =
      desired
      |> Enum.sort_by(&elem(&1, 0))
      |> Enum.reduce({[], [], []}, fn {component, data}, {added, changed, kept} ->
        case Map.fetch(current, component) do
          :error ->
            {added ++ [component], changed, kept}

          {:ok, now} ->
            wanted = normalise!(world, component, data)

            cond do
              wanted == now ->
                {added, changed, kept}

              untouched?(world, component, Map.get(last_set, component), now) ->
                {added, changed ++ [component], kept}

              true ->
                {added, changed, kept ++ [component]}
            end
        end
      end)

    removed =
      for {component, _} <- Enum.sort_by(current, &elem(&1, 0)),
          not Map.has_key?(desired, component),
          not play_state?(world, component),
          # the record's own, which no EDL sets
          component != Record.definition_component().name,
          do: component

    lineage = Record.entity_lineage(world, eid)
    lineage_change = if lineage != entity.extends, do: %{from: lineage, to: entity.extends}

    for component <- added ++ changed,
        do: ecs!(OdgnEcs.put(world, eid, component, desired[component]))

    for component <- removed, do: ecs!(OdgnEcs.remove(world, eid, component))
    if lineage_change, do: Record.put_entity_lineage(world, eid, entity.extends)

    plan =
      if kept != [],
        do: %{plan | kept: plan.kept ++ [%{components: kept, eid: eid, name: name}]},
        else: plan

    if added ++ changed ++ removed != [] or lineage_change do
      change = %{
        eid: eid,
        name: name,
        added: added,
        changed: changed,
        removed: removed,
        lineage: lineage_change
      }

      %{plan | updated: plan.updated ++ [change]}
    else
      plan
    end
  end

  defp untouched?(world, component, nil, _now), do: not play_state?(world, component)
  # Compared as Elixir values, not text: key order doesn't matter and `==`
  # treats 1 and 1.0 as equal.
  defp untouched?(_world, _component, saved, now), do: saved == now

  defp play_state?(world, component) do
    case OdgnEcs.component(world, component) do
      %Component{play_state: true} -> true
      _ -> false
    end
  end

  # -- Component definitions --------------------------------------------------

  @doc false
  def definition(%ComponentDef{name: name, columns: columns}) do
    {:ok, %Component{name: name, columns: Enum.map(columns, &column(name, &1))}}
  catch
    {:edl_error, error} -> {:error, error}
  end

  defp define(world, %ComponentDef{name: name} = defn) do
    component =
      case definition(defn) do
        {:ok, component} -> component
        {:error, error} -> throw({:edl_error, error})
      end

    # a definition the World already has keeps whether it is Play state,
    # which EDL can't say
    component =
      case OdgnEcs.component(world, name) do
        %Component{play_state: play_state} -> %{component | play_state: play_state}
        nil -> component
      end

    case OdgnEcs.define(world, component) do
      {:ok, world} -> world
      {:error, error} -> fail(:ecs, error.message)
    end
  end

  defp column(component, %OdgnEdl.Column{} = c) do
    type =
      Enum.find(Column.types(), &(Elixir.Atom.to_string(&1) == c.type)) ||
        fail(
          :invalid_definition,
          "Component '#{component}' column '#{c.name}' has unknown type '#{c.type}'."
        )

    %Column{
      name: c.name,
      type: type,
      optional: c.optional,
      unique: c.unique,
      default: default(c.default)
    }
  end

  # An EDL default is written raw; read it as the literal it looks like
  defp default(value) when is_binary(value) do
    s = String.trim(value)

    cond do
      s == "true" -> true
      s == "false" -> false
      Regex.match?(~r/^-?\d+$/, s) -> String.to_integer(s)
      Regex.match?(~r/^-?\d*\.\d+$/, s) -> elem(Float.parse(s), 0)
      Regex.match?(~r/^(".*"|'.*')$/s, s) -> String.slice(s, 1..-2//1)
      true -> s
    end
  end

  defp default(value), do: value

  # -- Scripts ----------------------------------------------------------------

  @doc false
  def script_src(components, path) do
    case components do
      %{@script => %{"src" => src}} when is_binary(src) and src != "" ->
        if path, do: Path.expand(src, Path.dirname(path)), else: src

      _ ->
        nil
    end
  end

  defp normalise!(world, component, data) do
    case OdgnEcs.component(world, component) do
      nil ->
        fail(:ecs, "Unknown component '#{component}'.")

      comp ->
        case Component.normalise(comp, data) do
          {:ok, normalised} -> normalised
          {:error, %OdgnEcs.Error{message: message}} -> fail(:ecs, message)
        end
    end
  end

  defp ecs!(:ok), do: :ok
  defp ecs!({:error, %OdgnEcs.Error{message: message}}), do: fail(:ecs, message)

  defp fail(kind, message), do: throw({:edl_error, Error.new(kind, message)})
end
