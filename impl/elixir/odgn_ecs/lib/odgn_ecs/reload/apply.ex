defmodule OdgnEcs.Reload.Apply do
  @moduledoc false
  alias OdgnEdl.{Migrate, Record, References}

  # The Reload version belongs to one open Writer. Old immutable session values
  # see the same counter, including after a successful no-op.
  def version(world) do
    :ets.lookup_element(world.cache, :reload_version, 2, 0)
  rescue
    ArgumentError -> :closed
  end

  def current(session) do
    version = version(session.world)

    cond do
      version == :closed ->
        {:error, :closed}

      version != session.version ->
        {:error, :superseded}

      OdgnEcs.recovery_required?(session.world) ->
        {:error, :recovery_required}

      true ->
        case revision(session.adapter) do
          :closed -> {:error, :adapter_closed}
          :unsupported -> {:error, :unsupported_adapter}
          _ -> :ok
        end
    end
  end

  defp revision(nil), do: nil

  defp revision(%module{} = adapter) do
    if function_exported?(module, :reload_revision, 1) do
      case module.reload_revision(adapter) do
        :closed -> :closed
        n when is_integer(n) and abs(n) <= 9_007_199_254_740_991 -> n
        _ -> :unsupported
      end
    else
      :unsupported
    end
  end

  defp revision(_), do: :unsupported

  # Keep the validity check with the plan, without retaining abandoned
  # previews in the World. The single-use flag is shared by copied terms.
  def seal(session, plan, defs) do
    # Use the validated schema, including definitions that have yet to be installed.
    targets =
      for row <- plan.entities,
          row.components,
          data <- [row.components, row.authored],
          {name, fields} <- data,
          %{type: :eid, name: key} <- defs[name].columns,
          id = fields[key],
          is_integer(id),
          into: MapSet.new(),
          do: id

    flag = :atomics.new(1, [])
    snapshot = {targets, snapshot(session, plan, targets)}
    binding = digest({session, plan, flag, snapshot})
    Map.put(plan, :token, {flag, snapshot, binding})
  end

  defp snapshot(%{world: world} = session, plan, targets) do
    defs = OdgnEcs.definitions(world)
    projected = for row <- plan.entities, row.components, row.eid, into: MapSet.new(), do: row.eid
    unique = for {name, c} <- defs, col <- c.columns, col.unique, do: [name, col.name]

    rows =
      for {id, data} <- OdgnEcs.select(world, Map.keys(defs)),
          values = Enum.map(unique, &get_in(data, &1)),
          MapSet.member?(projected, id) or MapSet.member?(targets, id) or
            Enum.any?(values, &(not is_nil(&1))),
          into: %{} do
        generation = OdgnEcs.entity_generation(world, id)

        if MapSet.member?(projected, id) do
          {id,
           {generation, data, Record.edl_value_maps(world, id), Record.entity_lineage(world, id)}}
        else
          {id, {generation, values}}
        end
      end

    atoms = for name <- Record.atom_names(world), do: {name, Record.atom_lineage(world, name)}

    writer = if world.backend == OdgnEcs.Mnesia, do: OdgnEcs.Mnesia.writer_generation(world)

    digest(
      {writer, revision(session.adapter), OdgnEcs.world_id(world), Record.hash(world), defs, rows,
       Record.deleted_definition_names(world), atoms, Record.script_owners(world)}
    )
  end

  defp digest(term), do: :crypto.hash(:sha256, :erlang.term_to_binary(term, [:deterministic]))

  def run(%{world: world} = session, plan) do
    with :ok <- current(session),
         :ok <- OdgnEcs.Inspect.check_ready(world),
         %{session_id: id, token: {flag, snapshot, binding}} when id == session.id <- plan,
         inspected = Map.delete(plan, :token),
         ^binding <- digest({session, inspected, flag, snapshot}),
         :ok <- :atomics.compare_exchange(flag, 1, 0, 1) do
      transaction(session, inspected, snapshot)
    else
      {:error, :busy} -> {:busy, []}
      {:error, :recovery_required} -> {:recovery_required, :previous_failure}
      {:error, reason} -> {:stale, reason}
      _ -> {:stale, :invalid_plan}
    end
  end

  defp transaction(%{world: world} = session, plan, snapshot) do
    # Keep commit outside the rollback handler. A failed acknowledgement
    # cannot establish whether the backend made the writes durable.
    case start(world) do
      :ok ->
        case prepare(session, plan, snapshot) do
          {:ok, reservation} ->
            case stage_safely(session, plan) do
              {:prepared, next, report} ->
                publish(next, report, reservation)

              refusal ->
                rollback(world, refusal)
                if reservation, do: reservation.(:abort)
                refusal
            end

          {:uncertain, reason} ->
            rollback(world, :ok)
            recovery(world, reason)

          refusal ->
            rollback(world, refusal)
        end

      {:error, reason} ->
        if world.backend.in_transaction?(world.state),
          do: rollback(world, {:failed, reason}),
          else: {:failed, reason}
    end
  catch
    kind, reason -> recovery(world, {kind, reason})
  end

  defp start(world) do
    OdgnEcs.begin(world)
  catch
    kind, reason -> {:error, {kind, reason}}
  end

  defp prepare(session, plan, {targets, digest}) do
    cond do
      snapshot(session, plan, targets) != digest ->
        {:stale, :changed}

      is_nil(plan.script_review) ->
        {:ok, nil}

      true ->
        %module{} = adapter = session.adapter
        module.prepare_scripts(adapter, plan.script_review)
    end
  catch
    # No World commit has started. Roll back the World but never guess
    # whether a Group reservation survived an interrupted preparation.
    kind, reason -> {:uncertain, {kind, reason}}
  end

  defp stage_safely(session, plan) do
    stage(session, plan)
  rescue
    e in MatchError ->
      case e.term do
        {:error, reason} -> {:failed, reason}
        _ -> {:failed, e}
      end

    e ->
      {:failed, e}
  catch
    kind, reason -> {:failed, {kind, reason}}
  end

  defp rollback(world, refusal) do
    true = world.backend.in_transaction?(world.state)
    :ok = OdgnEcs.rollback(world)
    refusal
  end

  defp publish(%{world: world} = next, report, reservation) do
    :ok = OdgnEcs.commit(world)
    if reservation, do: reservation.(:publish)
    :ets.insert(world.cache, {:reload_version, next.version})
    {:applied, next, report}
  end

  defp recovery(world, reason) do
    :ets.insert(world.cache, {:reload_recovery_required, true})
    {:recovery_required, reason}
  rescue
    ArgumentError -> {:recovery_required, reason}
  end

  defp stage(session, plan) do
    composition = plan.composition
    added = Enum.reject(composition.definitions, &OdgnEcs.component(session.world, &1.name))

    world =
      Enum.reduce(added, session.world, fn d, world ->
        {:ok, component} = Migrate.definition(d)
        {:ok, world} = OdgnEcs.define(world, component)
        world
      end)

    ids =
      for row <- plan.entities, row.components, into: %{} do
        {row.name, row.eid || allocate(world)}
      end

    declarations = Map.new(composition.entities, &{&1.name, &1})
    rows = Enum.map(plan.entities, &bind(world, &1, ids, declarations))

    writes =
      for row <- rows,
          row.components,
          name <- changed_components(row),
          do: {row.eid, name, row.components[name]}

    # Free keys before the first insert so a unique-value swap is atomic.
    for {id, name, data} <- writes,
        is_nil(data) or Enum.any?(OdgnEcs.component(world, name).columns, & &1.unique) do
      :ok = OdgnEcs.remove(world, id, name)
    end

    for {id, name, data} <- writes, data, do: :ok = OdgnEcs.put(world, id, name, data)

    previous = session.composition

    if bases(previous) != bases(composition) do
      :ok =
        Record.replace_atoms(
          world,
          Enum.map(
            composition.atoms,
            &%{
              name: &1.name,
              bases: &1.extends,
              src: Migrate.script_src(&1.own, composition.path)
            }
          )
        )
    end

    if previous.hash != composition.hash, do: :ok = Record.put_hash(world, composition.hash)

    noop =
      is_nil(plan.script_review) and previous == composition and added == [] and
        Enum.all?(rows, fn row ->
          is_nil(row.components) or
            (row.action == :existing and Enum.all?(row.changes, &(&1.action == :preserve)))
        end)

    report = %{
      ids: ids,
      entities: rows,
      affected_scripts: plan.affected_scripts,
      hash: composition.hash,
      noop: noop
    }

    next = %{
      session
      | world: world,
        version: session.version + 1,
        composition: composition,
        script_sources: plan.script_sources
    }

    {:prepared, next, report}
  end

  defp allocate(world) do
    {:ok, id} = OdgnEcs.create(world)
    id
  end

  defp bases(composition), do: Enum.map(composition.atoms, &{&1.name, &1.extends})

  defp changed_components(row) do
    for %{action: :apply, path: [name | _]} <- row.changes, uniq: true, do: name
  end

  defp bind(world, %{action: :missing, from: from} = row, _, _) when not is_nil(from) do
    :ok = Record.rename_deleted_definition_name(world, from, row.name, row.eid)
    row
  end

  defp bind(_, %{components: nil} = row, _, _), do: row

  defp bind(world, row, ids, declarations) do
    id = Map.fetch!(ids, row.name)
    bound = References.bind(%{row | eid: id}, ids)
    if row.action != :existing, do: :ok = Record.put_definition_name(world, row.name, id)
    bases = declarations[row.name].extends

    if row.action == :created or Record.entity_lineage(world, id) != bases do
      :ok = Record.put_entity_lineage(world, id, bases)
    end

    if row.action == :created or Enum.any?(row.changes, &(&1.action != :preserve)) do
      :ok = Record.replace_edl_values(world, id, bound.authored)
    end

    bound
  end
end
