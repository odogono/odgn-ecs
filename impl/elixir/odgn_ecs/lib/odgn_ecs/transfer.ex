defmodule OdgnEcs.Transfer do
  @moduledoc """
  Lossless World transfer, Restore and isolated Fork (ADR 0004).
  """

  alias OdgnEcs.{Error, Format, Snapshot}

  @doc """
  Captures a consistent committed boundary of `world` as an `%OdgnEcs.Snapshot{}`.

  Refuses open transactions (`:uncommitted_transaction`) and unmapped custom
  SQL tables (`:lossy_transfer`) without mutating the source.
  """
  @spec snapshot(OdgnEcs.t(), keyword()) :: {:ok, Snapshot.t()} | {:error, Error.t()}
  def snapshot(%OdgnEcs{backend: b, state: s} = world, opts \\ []) do
    if b.in_transaction?(s) do
      {:error,
       Error.new(
         :uncommitted_transaction,
         "Cannot snapshot a World while a transaction or savepoint is open."
       )}
    else
      do_snapshot(world, opts)
    end
  end

  defp do_snapshot(%OdgnEcs{backend: b, state: s} = world, opts) do
    host_collections = b.host_collections(s)

    host_items =
      Map.new(host_collections, fn {name, key_type} ->
        {name, b.host_scan(s, name, key_type, [])}
      end)

    host = %{collections: host_collections, items: host_items}

    with {:ok, host} <- apply_custom_tables(b, s, host, Keyword.get(opts, :custom_tables, %{})) do
      entities = b.entities(s)
      components = b.definitions(s) |> Enum.sort_by(& &1.name)

      data =
        Map.new(components, fn comp ->
          rows =
            OdgnEcs.select(world, [comp.name], with: [comp.name])
            |> Enum.map(fn {eid, comps} -> {eid, Map.fetch!(comps, comp.name)} end)

          {comp.name, rows}
        end)

      script_owners = b.edl_script_owners(s)

      atom_scripts =
        for %{kind: :atom, name: name, src: src} <- script_owners, into: %{}, do: {name, src}

      entity_scripts =
        for %{kind: :entity, eid: eid, src: src} <- script_owners, do: {eid, src}

      atoms =
        for name <- b.edl_atom_names(s) do
          %{
            name: name,
            bases: b.edl_atom_lineage(s, name) || [],
            src: Map.get(atom_scripts, name)
          }
        end

      entity_lineage =
        for eid <- entities,
            bases = b.edl_entity_lineage(s, eid),
            bases != [],
            do: {eid, bases}

      values =
        for eid <- entities,
            vals = b.edl_values(s, eid),
            map_size(vals) > 0,
            do: {eid, vals}

      deleted_names =
        b.edl_deleted_names(s)
        |> Enum.sort_by(fn {name, _eid} -> name end)

      systems =
        b.system_runs(s)
        |> Enum.sort_by(fn {name, _at} -> name end)

      snap = %Snapshot{
        format: 2,
        world_id: b.world_id(s),
        entities: entities,
        components: components,
        data: data,
        edl: %{
          hash: b.edl_hash(s),
          atoms: atoms,
          entity_lineage: entity_lineage,
          entity_scripts: entity_scripts,
          deleted_names: deleted_names,
          values: values
        },
        systems: systems,
        host: host,
        engine: %{
          world_time: b.engine_world_time(s),
          timers: b.engine_list_timers(s, []),
          waiting: b.engine_list_waiting(s),
          receipts: b.engine_list_receipts(s)
        }
      }

      {:ok, snap}
    end
  end

  defp apply_custom_tables(b, s, host, mappings) do
    if function_exported?(b, :custom_tables, 1) do
      tables = b.custom_tables(s)
      unmapped = Enum.reject(tables, &Map.has_key?(mappings, &1))

      if unmapped != [] do
        {:error,
         Error.new(
           :lossy_transfer,
           "Unmapped custom SQL table(s) cannot be transferred losslessly: #{Enum.join(unmapped, ", ")}. Supply explicit mappings in :custom_tables."
         )}
      else
        Enum.reduce_while(tables, {:ok, host}, fn table, {:ok, acc} ->
          case apply_one_custom_table(b, s, table, Map.fetch!(mappings, table), acc) do
            {:ok, next} -> {:cont, {:ok, next}}
            {:error, _} = err -> {:halt, err}
          end
        end)
      end
    else
      {:ok, host}
    end
  end

  defp apply_one_custom_table(_b, _s, _table, :ignore, host), do: {:ok, host}

  defp apply_one_custom_table(b, s, table, fun, host) when is_function(fun, 2) do
    rows = b.read_custom_table(s, table)

    case fun.(rows, host) do
      {:ok, next} -> {:ok, next}
      {:error, _} = err -> err
      next when is_map(next) -> {:ok, next}
    end
  end

  defp apply_one_custom_table(
         b,
         s,
         table,
         %{collection: col, key_type: kt, key: key_fn} = spec,
         host
       ) do
    case Map.fetch(host.collections, col) do
      {:ok, existing} when existing != kt ->
        {:error,
         Error.new(
           :invalid_value,
           "Host collection '#{col}' already has key type #{inspect(existing)}, cannot redeclare as #{inspect(kt)}."
         )}

      _ ->
        rows = b.read_custom_table(s, table)
        val_fn = Map.get(spec, :value, & &1)

        existing_items = Map.get(host.items, col, [])

        items =
          Enum.reduce(rows, existing_items, fn row, acc ->
            k = key_fn.(row)
            v = val_fn.(row)
            upsert_item(acc, k, v)
          end)

        {:ok,
         %{
           collections: Map.put(host.collections, col, kt),
           items: Map.put(host.items, col, items)
         }}
    end
  end

  defp upsert_item(items, key, value) do
    case Enum.find_index(items, fn {k, _} -> k == key end) do
      nil -> items ++ [{key, value}]
      idx -> List.replace_at(items, idx, {key, value})
    end
  end

  @doc """
  Restores a World from `snapshot` into an empty destination (`%OdgnEcs{}` or
  `nil` to open a fresh memory World). Requires `:writer_authority`.

  Returns `{:ok, world, %{abandoned_waiting: [...], writer_authority: authority}}`.
  """
  @spec restore(Snapshot.t(), OdgnEcs.t() | nil, keyword()) ::
          {:ok, OdgnEcs.t(),
           %{abandoned_waiting: [OdgnEcs.Store.stored_waiting()], writer_authority: String.t()}}
          | {:error, Error.t()}
  def restore(%Snapshot{} = snapshot, destination, opts) do
    authority = Keyword.get(opts, :writer_authority)

    if not (is_binary(authority) and String.trim(authority) != "") do
      {:error,
       Error.new(
         :authority_required,
         "Restoring a World requires a non-empty fresh :writer_authority."
       )}
    else
      with {:ok, world} <- resolve_destination(destination),
           :ok <- assert_empty_destination(world),
           {:ok, target_id} <- Format.normalise_world_id(snapshot.world_id),
           {:ok, loaded} <- load_snapshot(snapshot, world, target_id, snapshot.host, true) do
        {:ok, loaded,
         %{
           abandoned_waiting: snapshot.engine.waiting,
           writer_authority: authority
         }}
      end
    end
  end

  @doc """
  Creates an isolated Fork of a World from `snapshot` into an empty destination
  (`%OdgnEcs{}` or `nil` to open a fresh memory World).

  Assigns a new World ID, preserves entity IDs, components, References, EDL
  history, World time, System schedules and timers, copies Host collections with
  optional `:transform_host_collections`, and clears Waiting inputs and Step
  receipts.
  """
  @spec fork(Snapshot.t(), OdgnEcs.t() | nil, keyword()) ::
          {:ok, OdgnEcs.t()} | {:error, Error.t()}
  def fork(%Snapshot{} = snapshot, destination \\ nil, opts \\ []) do
    with {:ok, source_id} <- Format.normalise_world_id(snapshot.world_id),
         {:ok, target_id} <- resolve_fork_id(source_id, Keyword.get(opts, :world_id)),
         {:ok, world} <- resolve_destination(destination),
         :ok <- assert_empty_destination(world),
         host =
           apply_host_transform(snapshot.host, Keyword.get(opts, :transform_host_collections)),
         {:ok, loaded} <- load_snapshot(snapshot, world, target_id, host, false) do
      {:ok, loaded}
    end
  end

  defp resolve_destination(nil), do: OdgnEcs.open()
  defp resolve_destination(%OdgnEcs{} = world), do: {:ok, world}

  defp resolve_fork_id(source_id, nil) do
    id = generate_distinct_id(source_id)
    {:ok, id}
  end

  defp resolve_fork_id(source_id, supplied) do
    with {:ok, normalized} <- Format.normalise_world_id(supplied) do
      if normalized == source_id do
        {:error,
         Error.new(
           :invalid_value,
           "A Fork must receive a new World ID distinct from the source World ID."
         )}
      else
        {:ok, normalized}
      end
    end
  end

  defp generate_distinct_id(source_id) do
    id = Format.generate_world_id()
    if id == source_id, do: generate_distinct_id(source_id), else: id
  end

  defp assert_empty_destination(%OdgnEcs{backend: b, state: s}) do
    cond do
      b.in_transaction?(s) ->
        {:error,
         Error.new(
           :uncommitted_transaction,
           "Cannot transfer into a destination with an open transaction."
         )}

      b.entities(s) != [] or b.definitions(s) != [] or map_size(b.host_collections(s)) > 0 or
        map_size(b.system_runs(s)) > 0 or b.engine_list_timers(s, []) != [] or
        b.engine_list_receipts(s) != [] or b.engine_list_waiting(s) != [] ->
        {:error,
         Error.new(
           :lossy_transfer,
           "Destination World must be empty before Restore or Fork."
         )}

      true ->
        :ok
    end
  end

  defp apply_host_transform(host, nil), do: host

  defp apply_host_transform(host, fun) when is_function(fun, 1) do
    fun.(host)
  end

  defp apply_host_transform(host, transforms) when is_map(transforms) do
    Enum.reduce(transforms, host, fn {name, action}, acc ->
      if Map.has_key?(acc.collections, name) do
        case action do
          :drop ->
            %{
              collections: Map.delete(acc.collections, name),
              items: Map.delete(acc.items, name)
            }

          :clear ->
            %{acc | items: Map.put(acc.items, name, [])}

          fun when is_function(fun, 1) ->
            %{acc | items: Map.put(acc.items, name, fun.(Map.get(acc.items, name, [])))}
        end
      else
        acc
      end
    end)
  end

  defp load_snapshot(
         %Snapshot{} = snapshot,
         %OdgnEcs{backend: b, state: s} = world,
         target_id,
         host,
         include_recovery
       ) do
    with :ok <- OdgnEcs.begin(world) do
      try do
        with :ok <- b.set_world_id(s, target_id),
             :ok <- restore_entities(b, s, snapshot.entities),
             {:ok, world} <- restore_components(world, snapshot.components, snapshot.data),
             :ok <- restore_edl(b, s, snapshot.edl),
             :ok <- restore_systems(b, s, snapshot.systems),
             :ok <- restore_host(world, host),
             :ok <- restore_engine(b, s, snapshot.engine, include_recovery),
             :ok <- OdgnEcs.commit(world) do
          _ = OdgnEcs.take_changes(world)
          {:ok, world}
        else
          {:error, _} = err ->
            _ = safe_rollback(world)
            err
        end
      rescue
        e in Error ->
          _ = safe_rollback(world)
          {:error, e}

        e ->
          _ = safe_rollback(world)
          reraise e, __STACKTRACE__
      end
    end
  end

  defp safe_rollback(world) do
    try do
      OdgnEcs.rollback(world)
    rescue
      _ -> :ok
    end
  end

  defp restore_entities(b, s, entities) do
    Enum.each(entities, &b.ensure_entity(s, &1))
    :ok
  end

  defp restore_components(world, components, data) do
    with {:ok, world} <-
           Enum.reduce_while(components, {:ok, world}, fn comp, {:ok, w} ->
             case OdgnEcs.define(w, comp) do
               {:ok, w2} -> {:cont, {:ok, w2}}
               {:error, _} = err -> {:halt, err}
             end
           end) do
      Enum.reduce_while(components, {:ok, world}, fn comp, {:ok, w} ->
        case Map.get(data, comp.name, []) do
          [] ->
            {:cont, {:ok, w}}

          rows ->
            case OdgnEcs.put_many(w, comp.name, rows) do
              :ok -> {:cont, {:ok, w}}
              {:error, _} = err -> {:halt, err}
            end
        end
      end)
    end
  end

  defp restore_edl(b, s, edl) do
    has_edl =
      edl.hash != nil or edl.atoms != [] or edl.entity_lineage != [] or
        edl.entity_scripts != [] or edl.deleted_names != [] or edl.values != []

    if has_edl do
      :ok = b.edl_ensure(s)
      if edl.hash != nil, do: :ok = b.edl_put_hash(s, edl.hash)
      if edl.atoms != [], do: :ok = b.edl_replace_atoms(s, edl.atoms)

      Enum.each(edl.entity_lineage, fn {eid, bases} ->
        :ok = b.edl_put_entity_lineage(s, eid, bases)
      end)

      if edl.entity_scripts != [] do
        :ok = b.edl_sync_entity_scripts(s, edl.entity_scripts)
      end

      Enum.each(edl.deleted_names, fn {name, eid} ->
        :ok = b.edl_put_deleted_name(s, name, eid)
      end)

      Enum.each(edl.values, fn {eid, vals} ->
        :ok = b.edl_replace_values(s, eid, vals)
      end)
    end

    :ok
  end

  defp restore_systems(b, s, systems) do
    Enum.each(systems, fn {name, at} -> :ok = b.record_system_run(s, name, at) end)
    :ok
  end

  defp restore_host(world, %{collections: cols, items: items}) do
    Enum.reduce_while(cols, :ok, fn {name, key_type}, :ok ->
      with :ok <- OdgnEcs.define_collection(world, name, key_type) do
        Enum.reduce_while(Map.get(items, name, []), :ok, fn {k, v}, :ok ->
          case OdgnEcs.host_put(world, name, k, v) do
            :ok -> {:cont, :ok}
            {:error, _} = err -> {:halt, err}
          end
        end)
        |> case do
          :ok -> {:cont, :ok}
          {:error, _} = err -> {:halt, err}
        end
      else
        {:error, _} = err -> {:halt, err}
      end
    end)
  end

  defp restore_engine(b, s, engine, include_recovery) do
    has_engine =
      engine.world_time != 0 or engine.timers != [] or
        (include_recovery and (engine.receipts != [] or engine.waiting != []))

    if has_engine do
      :ok = b.engine_ensure(s)
      if engine.world_time != 0, do: :ok = b.engine_put_world_time(s, engine.world_time)

      Enum.each(engine.timers, fn t -> :ok = b.engine_restore_timer(s, t) end)

      if include_recovery do
        Enum.each(engine.receipts, fn r -> :ok = b.engine_put_receipt(s, r) end)

        Enum.each(engine.waiting, fn %{actor: actor, input: input} ->
          {:ok, _} = b.engine_insert_waiting(s, actor, input)
        end)
      end
    end

    :ok
  end
end
