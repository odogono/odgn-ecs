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
      with :ok <- OdgnEcs.savepoint(world, "ecs_snapshot") do
        try do
          do_snapshot(world, opts)
        after
          _ = OdgnEcs.release(world, "ecs_snapshot")
        end
      end
    end
  end

  defp do_snapshot(%OdgnEcs{backend: b, state: s} = world, opts) do
    host_collections = b.host_collections(s)

    host_items =
      Map.new(host_collections, fn {name, key_type} ->
        {name, b.host_scan(s, name, key_type, [])}
      end)

    host = %{collections: host_collections, items: host_items}

    with {:ok, host, ignored} <-
           apply_custom_tables(b, s, host, Keyword.get(opts, :custom_tables, %{})) do
      entities = b.entities(s)
      {components, data} = capture_components(world)

      systems =
        b.system_runs(s)
        |> Enum.sort_by(fn {name, _at} -> name end)

      snap = %Snapshot{
        format: 2,
        world_id: b.world_id(s),
        entities: entities,
        components: components,
        data: data,
        edl: capture_edl(b, s, entities),
        systems: systems,
        host: host,
        ignored_custom_tables: ignored,
        engine: capture_engine(b, s)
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
        Enum.reduce_while(tables, {:ok, host, []}, fn table, {:ok, acc, ignored} ->
          case apply_one_custom_table(b, s, table, Map.fetch!(mappings, table), acc) do
            {:ok, next, :ignored} -> {:cont, {:ok, next, ignored ++ [table]}}
            {:ok, next} -> {:cont, {:ok, next, ignored}}
            {:error, _} = err -> {:halt, err}
          end
        end)
      end
    else
      {:ok, host, []}
    end
  end

  defp apply_one_custom_table(_b, _s, _table, :ignore, host), do: {:ok, host, :ignored}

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

        with {:ok, items} <-
               Enum.reduce_while(rows, {:ok, existing_items}, fn row, {:ok, acc} ->
                 k = key_fn.(row)
                 v = val_fn.(row)

                 case insert_unique_item(acc, col, k, v) do
                   {:ok, next} -> {:cont, {:ok, next}}
                   {:error, _} = err -> {:halt, err}
                 end
               end) do
          {:ok,
           %{
             collections: Map.put(host.collections, col, kt),
             items: Map.put(host.items, col, items)
           }}
        end
    end
  end

  defp insert_unique_item(items, collection, key, value) do
    if Enum.any?(items, fn {k, _} -> k == key end) do
      {:error,
       Error.new(
         :lossy_transfer,
         "Custom SQL table mapping overwrites existing key '#{key}' in Host collection '#{collection}'."
       )}
    else
      {:ok, items ++ [{key, value}]}
    end
  end

  @doc """
  Restores a World from `snapshot` into an empty destination (`%OdgnEcs{}` or
  `nil` to open a fresh memory World). Requires a fresh positive integer
  `:writer_generation`.

  Waiting inputs from the snapshot are preserved in the destination so the
  engine's restart path reports them as abandoned once.

  Returns `{:ok, world, %{ignored_custom_tables: [...], writer_generation: generation}}`.
  """
  @spec restore(Snapshot.t(), OdgnEcs.t() | nil, keyword()) ::
          {:ok, OdgnEcs.t(),
           %{ignored_custom_tables: [String.t()], writer_generation: pos_integer()}}
          | {:error, Error.t()}
  def restore(%Snapshot{} = snapshot, destination, opts) do
    generation = Keyword.get(opts, :writer_generation)

    if not (is_integer(generation) and generation >= 1) do
      {:error,
       Error.new(
         :authority_required,
         "Restoring a World requires a fresh positive integer :writer_generation."
       )}
    else
      with {:ok, world} <- resolve_destination(destination),
           :ok <- assert_empty_destination(world),
           {:ok, target_id} <- Format.normalise_world_id(snapshot.world_id),
           {:ok, loaded} <- load_snapshot(snapshot, world, target_id, generation) do
        {:ok, loaded,
         %{
           ignored_custom_tables: snapshot.ignored_custom_tables || [],
           writer_generation: generation
         }}
      end
    end
  end

  @doc """
  Creates an isolated Fork of a World from `snapshot` into an empty destination
  (`%OdgnEcs{}` or `nil` to open a fresh memory World).

  Always generates a fresh World ID, preserves entity IDs, components,
  References, EDL history, World time, System schedules and timers, copies Host
  collections with optional `:transform_host_collections`, and clears Waiting
  inputs and Step receipts.
  """
  @spec fork(Snapshot.t(), OdgnEcs.t() | nil, keyword()) ::
          {:ok, OdgnEcs.t()} | {:error, Error.t()}
  def fork(%Snapshot{} = snapshot, destination \\ nil, opts \\ []) do
    with {:ok, source_id} <- Format.normalise_world_id(snapshot.world_id),
         target_id = generate_distinct_id(source_id),
         {:ok, world} <- resolve_destination(destination),
         :ok <- assert_empty_destination(world),
         host =
           apply_host_transform(snapshot.host, Keyword.get(opts, :transform_host_collections)),
         engine = %{snapshot.engine | receipts: [], waiting: []},
         {:ok, loaded} <-
           load_snapshot(%{snapshot | host: host, engine: engine}, world, target_id) do
      {:ok, loaded}
    end
  end

  defp resolve_destination(nil), do: OdgnEcs.open()
  defp resolve_destination(%OdgnEcs{} = world), do: {:ok, world}

  defp generate_distinct_id(source_id) do
    id = Format.generate_world_id()
    if id == source_id, do: generate_distinct_id(source_id), else: id
  end

  defp assert_empty_destination(world) do
    with :ok <- assert_idle(world), do: assert_no_state(world)
  end

  defp assert_idle(%OdgnEcs{backend: b, state: s}) do
    if b.in_transaction?(s) do
      {:error,
       Error.new(
         :uncommitted_transaction,
         "Cannot transfer into a destination with an open transaction."
       )}
    else
      :ok
    end
  end

  defp assert_no_state(%OdgnEcs{backend: b, state: s}) do
    if Enum.any?(b.present_state(s), fn {_category, present} -> present end) do
      {:error,
       Error.new(:lossy_transfer, "Destination World must be empty before Restore or Fork.")}
    else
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

  defp validate_non_empty_utf8(value, _label)
       when is_binary(value) and byte_size(value) > 0 do
    if String.valid?(value),
      do: :ok,
      else: {:error, Error.new(:invalid_value, "Value must be a valid UTF-8 string.")}
  end

  defp validate_non_empty_utf8(_value, label),
    do: {:error, Error.new(:invalid_value, "#{label} must be a non-empty valid UTF-8 string.")}

  defp validate_utf8(value, _label) when is_binary(value) do
    if String.valid?(value),
      do: :ok,
      else: {:error, Error.new(:invalid_value, "Value must be a valid UTF-8 string.")}
  end

  defp validate_utf8(_value, label),
    do: {:error, Error.new(:invalid_value, "#{label} must be a valid UTF-8 string.")}

  defp validate_engine(engine) do
    with :ok <- validate_world_time(engine.world_time),
         :ok <- validate_timers(engine.timers),
         :ok <- validate_receipts(engine.receipts),
         :ok <- validate_waiting(engine.waiting) do
      :ok
    end
  end

  defp validate_world_time(t) when is_integer(t) and t >= 0 do
    if t <= OdgnEcsEngine.Tables.max_world_time() do
      :ok
    else
      {:error,
       Error.new(
         :invalid_value,
         "Snapshot engine.world_time must be an integer from 0 to #{OdgnEcsEngine.Tables.max_world_time()}."
       )}
    end
  end

  defp validate_world_time(_),
    do:
      {:error,
       Error.new(
         :invalid_value,
         "Snapshot engine.world_time must be an integer from 0 to #{OdgnEcsEngine.Tables.max_world_time()}."
       )}

  defp validate_timers(timers) do
    min_at = OdgnEcsEngine.Tables.min_timer_at()
    max_at = OdgnEcsEngine.Tables.max_timer_at()

    Enum.reduce_while(timers, :ok, fn t, :ok ->
      with true <- is_integer(t["id"]) and t["id"] > 0,
           true <- is_integer(t["owner"]),
           true <- is_integer(t["at"]) and t["at"] >= min_at and t["at"] <= max_at,
           :ok <- validate_non_empty_utf8(t["script"], "Snapshot timer script"),
           :ok <- validate_non_empty_utf8(t["name"], "Snapshot timer name"),
           :ok <- validate_non_empty_utf8(t["message"], "Snapshot timer message"),
           :ok <- validate_utf8(t["args"], "Snapshot timer args") do
        {:cont, :ok}
      else
        false ->
          {:halt,
           {:error, Error.new(:invalid_value, "Snapshot timer has invalid numeric field.")}}

        {:error, _} = err ->
          {:halt, err}
      end
    end)
  end

  defp validate_receipts(receipts) do
    max_wt = OdgnEcsEngine.Tables.max_world_time()

    Enum.reduce_while(receipts, :ok, fn r, :ok ->
      with :ok <- validate_non_empty_utf8(r.key, "Step idempotency key"),
           true <- is_integer(r.world_time) and r.world_time >= 0 and r.world_time <= max_wt,
           :ok <-
             if(Map.get(r, :has_result, false),
               do: OdgnEcs.validate_json_value(Map.get(r, :result)),
               else: :ok
             ) do
        {:cont, :ok}
      else
        false ->
          {:halt,
           {:error,
            Error.new(
              :invalid_value,
              "Snapshot receipt world_time must be an integer from 0 to #{max_wt}."
            )}}

        {:error, _} = err ->
          {:halt, err}
      end
    end)
  end

  defp validate_waiting(waiting) do
    Enum.reduce_while(waiting, :ok, fn %{actor: actor, input: input}, :ok ->
      with true <- is_nil(actor) or is_integer(actor),
           :ok <- validate_utf8(input, "Snapshot waiting input") do
        {:cont, :ok}
      else
        false ->
          {:halt,
           {:error,
            Error.new(:invalid_value, "Snapshot waiting actor must be nil or an integer.")}}

        {:error, _} = err ->
          {:halt, err}
      end
    end)
  end

  defp load_snapshot(
         %Snapshot{} = snapshot,
         %OdgnEcs{backend: b, state: s} = world,
         target_id,
         generation \\ nil
       ) do
    with :ok <- validate_engine(snapshot.engine),
         :ok <- assert_idle(world),
         :ok <- OdgnEcs.begin_replacement(world) do
      try do
        # A Fork transformation may have changed the destination since the first check.
        with :ok <- assert_no_state(world),
             :ok <- b.set_world_id(s, target_id),
             :ok <- maybe_set_writer_generation(b, s, generation),
             :ok <- restore_entities(world, snapshot.entities),
             {:ok, world} <- restore_components(world, snapshot.components, snapshot.data),
             :ok <- restore_edl(b, s, snapshot.edl),
             :ok <- restore_systems(b, s, snapshot.systems),
             :ok <- restore_host(world, snapshot.host),
             :ok <- restore_engine(b, s, snapshot.engine),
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

  defp maybe_set_writer_generation(_b, _s, nil), do: :ok

  defp maybe_set_writer_generation(b, s, generation) do
    if function_exported?(b, :set_writer_generation, 2) do
      b.set_writer_generation(s, generation)
    else
      :ok
    end
  end

  defp safe_rollback(world) do
    try do
      OdgnEcs.rollback(world)
    rescue
      _ -> :ok
    end
  end

  defp restore_entities(world, entities) do
    Enum.each(entities, &OdgnEcs.restore_entity(world, &1))
    :ok
  end

  defp capture_components(%OdgnEcs{backend: b, state: s} = world) do
    components = b.definitions(s) |> Enum.sort_by(& &1.name)

    data =
      Map.new(components, fn comp ->
        rows =
          OdgnEcs.select(world, [comp.name], with: [comp.name])
          |> Enum.map(fn {eid, comps} -> {eid, Map.fetch!(comps, comp.name)} end)

        {comp.name, rows}
      end)

    {components, data}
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

  defp capture_edl(b, s, entities) do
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

    %{
      hash: b.edl_hash(s),
      atoms: atoms,
      entity_lineage: entity_lineage,
      entity_scripts: entity_scripts,
      deleted_names: deleted_names,
      values: values
    }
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

  defp capture_engine(b, s) do
    %{
      world_time: b.engine_world_time(s),
      timers: b.engine_list_timers(s, []),
      waiting: b.engine_list_waiting(s),
      receipts: b.engine_list_receipts(s)
    }
  end

  defp restore_engine(b, s, engine) do
    has_engine =
      engine.world_time != 0 or engine.timers != [] or
        engine.receipts != [] or engine.waiting != []

    if has_engine do
      :ok = b.engine_ensure(s)
      if engine.world_time != 0, do: :ok = b.engine_put_world_time(s, engine.world_time)

      Enum.each(engine.timers, fn t -> :ok = b.engine_restore_timer(s, t) end)

      Enum.each(engine.receipts, fn r -> :ok = b.engine_put_receipt(s, r) end)

      Enum.each(engine.waiting, fn %{actor: actor, input: input} ->
        {:ok, _} = b.engine_insert_waiting(s, actor, input)
      end)
    end

    :ok
  end
end
