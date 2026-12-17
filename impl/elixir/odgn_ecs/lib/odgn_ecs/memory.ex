defmodule OdgnEcs.Memory do
  @moduledoc """
  A pure in-memory `OdgnEcs.Store` backend (ADR 0004, ADR 0005).

  Holds a fresh, private World in an ETS table owned by the process that
  opened it, with no SQLite connection. Closing the World or exiting the
  owning process discards its state automatically. Transactions and nested
  savepoints snapshot an immutable state struct in O(1), while monotonic timer
  and waiting-input IDs keep advancing across the open backend.
  """

  @behaviour OdgnEcs.Store

  alias OdgnEcs.{Column, Component, Error, Format}

  defstruct [:table, :world_id]

  defmodule Data do
    @moduledoc false
    defstruct entities: MapSet.new(),
              definitions: %{},
              tables: %{},
              change_notes: %{},
              system_runs: %{},
              edl_hash: nil,
              edl_atoms: [],
              edl_atom_map: %{},
              edl_entity_lineage: %{},
              edl_entity_scripts: [],
              edl_deleted_names: %{},
              edl_values: %{},
              engine_world_time: 0,
              engine_timers: [],
              engine_waiting: [],
              engine_receipts: %{},
              host_collections: %{},
              host_items: %{},
              world_id: nil
  end

  # -- Opening and closing ----------------------------------------------------

  @impl true
  def open(_target, opts) do
    world_id_result =
      case Keyword.get(opts, :world_id) do
        nil -> {:ok, Format.generate_world_id()}
        id -> Format.normalise_world_id(id)
      end

    with {:ok, world_id} <- world_id_result do
      table = :ets.new(:odgn_ecs_memory, [:set, :public])

      :ets.insert(table, [
        {:state, %Data{world_id: world_id}},
        {:stack, []},
        {:next_timer_id, 0},
        {:next_waiting_id, 0}
      ])

      {:ok, %__MODULE__{table: table, world_id: world_id}}
    end
  end

  @impl true
  def world_id(%__MODULE__{table: table, world_id: fallback}) do
    get_state!(table).world_id || fallback
  end

  @impl true
  def set_world_id(%__MODULE__{table: table}, next_id) do
    state = get_state!(table)

    with {:ok, normalized} <- Format.normalise_world_id(next_id) do
      put_state!(table, %{state | world_id: normalized})
      :ok
    end
  end

  @impl true
  def in_transaction?(%__MODULE__{table: table}) do
    get_stack!(table) != []
  end

  # Compare fields inside ETS so that inspecting a populated destination
  # only copies booleans out of the table, never the World's rows.
  @impl true
  def present_state(%__MODULE__{table: table}) do
    defaults = %Data{}

    fields = [
      :entities,
      :definitions,
      :system_runs,
      :host_collections,
      :engine_timers,
      :engine_waiting,
      :engine_receipts,
      :engine_world_time,
      :edl_hash,
      :edl_atoms,
      :edl_entity_lineage,
      :edl_entity_scripts,
      :edl_deleted_names,
      :edl_values
    ]

    projection =
      Map.new(fields, fn key ->
        {key, {:"=/=", {:map_get, key, :"$1"}, {:const, Map.fetch!(defaults, key)}}}
      end)

    [flags] = :ets.select(table, [{{:state, :"$1"}, [], [projection]}])

    %{
      entities: flags.entities,
      components: flags.definitions,
      systems: flags.system_runs,
      host: flags.host_collections,
      timers: flags.engine_timers,
      waiting: flags.engine_waiting,
      receipts: flags.engine_receipts,
      world_time: flags.engine_world_time,
      edl:
        flags.edl_hash or flags.edl_atoms or flags.edl_entity_lineage or
          flags.edl_entity_scripts or flags.edl_deleted_names or flags.edl_values,
      frame_time: false,
      custom_tables: false,
      unknown_metadata: false
    }
  end

  @impl true
  def close(%__MODULE__{table: table}) do
    try do
      :ets.delete(table)
    rescue
      ArgumentError -> :ok
    end

    :ok
  end

  @doc false
  def open_with_data(%Data{world_id: world_id} = data, next_timer_id \\ 0, next_waiting_id \\ 0) do
    table = :ets.new(:odgn_ecs_memory, [:set, :public])

    :ets.insert(table, [
      {:state, data},
      {:stack, []},
      {:next_timer_id, next_timer_id},
      {:next_waiting_id, next_waiting_id}
    ])

    %__MODULE__{table: table, world_id: world_id}
  end

  @doc false
  def snapshot_data(%__MODULE__{table: table}), do: get_state!(table)

  @doc false
  def restore_data(%__MODULE__{table: table}, %Data{} = data, stack) do
    put_state!(table, data)
    put_stack!(table, stack)
    :ok
  end

  @doc false
  def stack(%__MODULE__{table: table}), do: get_stack!(table)

  # -- Components -------------------------------------------------------------

  @impl true
  def definitions(%__MODULE__{table: table}) do
    Map.values(get_state!(table).definitions)
  end

  @impl true
  def definition(%__MODULE__{table: table}, name) do
    Map.get(get_state!(table).definitions, name)
  end

  @impl true
  def define(%__MODULE__{table: table}, nil, %Component{name: name} = next, _changes) do
    data = get_state!(table)

    next_data = %{
      data
      | definitions: Map.put(data.definitions, name, next),
        tables: Map.put_new(data.tables, name, %{})
    }

    put_state!(table, next_data)
    :ok
  end

  def define(%__MODULE__{table: table}, %Component{}, %Component{name: name} = next, changes) do
    data = get_state!(table)
    rows = Map.get(data.tables, name, %{})

    with {:ok, rows} <- apply_changes(rows, next, changes),
         :ok <- validate_unique(next, rows, :incompatible_change),
         :ok <- validate_references(next, rows, data.entities, :dangling_reference) do
      next_data = %{
        data
        | definitions: Map.put(data.definitions, name, next),
          tables: Map.put(data.tables, name, rows)
      }

      put_state!(table, next_data)
      :ok
    end
  end

  defp apply_changes(rows, next, changes) do
    Enum.reduce_while(changes, {:ok, rows}, fn change, {:ok, acc} ->
      case apply_change(acc, next, change) do
        {:ok, updated} -> {:cont, {:ok, updated}}
        {:error, _} = err -> {:halt, err}
      end
    end)
  end

  defp apply_change(rows, next, {:add, %Column{name: col_name} = col}) do
    case Component.default_value(next, col) do
      {:ok, val} ->
        {:ok, Map.new(rows, fn {eid, row} -> {eid, Map.put(row, col_name, val)} end)}

      {:error, _} = err ->
        err
    end
  end

  defp apply_change(rows, next, {:fill, %Column{name: col_name} = col}) do
    case Component.default_value(next, col) do
      {:ok, val} ->
        updated =
          Map.new(rows, fn {eid, row} ->
            if Map.get(row, col_name) == nil do
              {eid, Map.put(row, col_name, val)}
            else
              {eid, row}
            end
          end)

        {:ok, updated}

      {:error, _} = err ->
        err
    end
  end

  defp apply_change(rows, _next, {:drop, col_name}) do
    {:ok, Map.new(rows, fn {eid, row} -> {eid, Map.delete(row, col_name)} end)}
  end

  defp apply_change(rows, _next, :rebuild), do: {:ok, rows}

  # -- Entities ---------------------------------------------------------------

  @impl true
  def create(%__MODULE__{table: table}) do
    data = get_state!(table)
    eid = if MapSet.size(data.entities) == 0, do: 1, else: Enum.max(data.entities) + 1

    next_data = %{
      data
      | entities: MapSet.put(data.entities, eid),
        edl_entity_lineage: Map.delete(data.edl_entity_lineage, eid),
        edl_values: Map.delete(data.edl_values, eid),
        edl_entity_scripts: Enum.reject(data.edl_entity_scripts, fn {id, _} -> id == eid end)
    }

    put_state!(table, next_data)
    {:ok, eid}
  end

  @impl true
  def ensure_entity(%__MODULE__{table: table}, eid) do
    data = get_state!(table)

    if MapSet.member?(data.entities, eid) do
      :ok
    else
      put_state!(table, %{data | entities: MapSet.put(data.entities, eid)})
      :ok
    end
  end

  @impl true
  def exists?(%__MODULE__{table: table}, eid) do
    MapSet.member?(get_state!(table).entities, eid)
  end

  @impl true
  def entities(%__MODULE__{table: table}) do
    get_state!(table).entities |> MapSet.to_list() |> Enum.sort()
  end

  @impl true
  def delete(%__MODULE__{table: table}, eid) do
    data = get_state!(table)

    if not MapSet.member?(data.entities, eid) do
      :ok
    else
      # Phase 1: transitive cascade closure
      to_delete = cascade_closure(data, MapSet.new([eid]), [eid])

      # Phase 2: check restrict references from surviving entities
      case check_restrict(data, to_delete) do
        :ok ->
          # Phase 3: delete entities, record deleted EDL names, nullify references
          next_data = apply_delete(data, to_delete)
          put_state!(table, next_data)
          :ok

        {:error, _} = err ->
          err
      end
    end
  end

  defp cascade_closure(_data, acc, []), do: acc

  defp cascade_closure(data, acc, [target | rest]) do
    newly_cascaded =
      for {comp_name, comp} <- data.definitions,
          cascade_cols =
            Enum.filter(comp.columns, &(&1.type == :eid and &1.on_delete == :cascade)),
          cascade_cols != [],
          {holder_eid, row} <- Map.get(data.tables, comp_name, %{}),
          not MapSet.member?(acc, holder_eid),
          Enum.any?(cascade_cols, &(Map.get(row, &1.name) == target)),
          uniq: true do
        holder_eid
      end

    next_acc = Enum.reduce(newly_cascaded, acc, &MapSet.put(&2, &1))
    cascade_closure(data, next_acc, rest ++ newly_cascaded)
  end

  defp check_restrict(data, to_delete) do
    conflict =
      Enum.find_value(data.definitions, fn {comp_name, comp} ->
        restrict_cols =
          Enum.filter(comp.columns, &(&1.type == :eid and &1.on_delete == :restrict))

        if restrict_cols == [] do
          nil
        else
          rows = Map.get(data.tables, comp_name, %{})

          Enum.find_value(rows, fn {holder_eid, row} ->
            if MapSet.member?(to_delete, holder_eid) do
              nil
            else
              Enum.find_value(restrict_cols, fn col ->
                ref = Map.get(row, col.name)

                if ref != nil and MapSet.member?(to_delete, ref) do
                  Error.new(
                    :referenced,
                    "Entity #{ref} is referenced by #{comp_name}.#{col.name} of #{holder_eid}."
                  )
                end
              end)
            end
          end)
        end
      end)

    if conflict, do: {:error, conflict}, else: :ok
  end

  defp apply_delete(data, to_delete) do
    edl_def_table = Map.get(data.tables, "edl_definition", %{})

    deleted_names =
      Enum.reduce(to_delete, data.edl_deleted_names, fn target, acc ->
        case Map.get(edl_def_table, target) do
          %{"name" => name} when is_binary(name) -> Map.put(acc, name, target)
          _ -> acc
        end
      end)

    {tables_after_remove, notes_after_remove} =
      Enum.reduce(data.tables, {%{}, data.change_notes}, fn {comp_name, rows}, {t_acc, n_acc} ->
        {remaining, next_notes} =
          Enum.reduce(rows, {%{}, n_acc}, fn {holder_eid, row}, {r_acc, cn_acc} ->
            if MapSet.member?(to_delete, holder_eid) do
              {r_acc, note_change(cn_acc, holder_eid, comp_name, true)}
            else
              {Map.put(r_acc, holder_eid, row), cn_acc}
            end
          end)

        {Map.put(t_acc, comp_name, remaining), next_notes}
      end)

    {final_tables, final_notes} =
      Enum.reduce(data.definitions, {tables_after_remove, notes_after_remove}, fn {comp_name,
                                                                                   comp},
                                                                                  {t_acc, n_acc} ->
        nullify_cols = Enum.filter(comp.columns, &(&1.type == :eid and &1.on_delete == :nullify))

        if nullify_cols == [] do
          {t_acc, n_acc}
        else
          rows = Map.get(t_acc, comp_name, %{})

          {updated_rows, updated_notes} =
            Enum.reduce(rows, {%{}, n_acc}, fn {holder_eid, row}, {r_acc, cn_acc} ->
              {next_row, changed?} =
                Enum.reduce(nullify_cols, {row, false}, fn col, {row_acc, ch} ->
                  ref = Map.get(row_acc, col.name)

                  if ref != nil and MapSet.member?(to_delete, ref) do
                    {Map.put(row_acc, col.name, nil), true}
                  else
                    {row_acc, ch}
                  end
                end)

              next_cn =
                if changed?, do: note_change(cn_acc, holder_eid, comp_name, true), else: cn_acc

              {Map.put(r_acc, holder_eid, next_row), next_cn}
            end)

          {Map.put(t_acc, comp_name, updated_rows), updated_notes}
        end
      end)

    %{
      data
      | entities: MapSet.difference(data.entities, to_delete),
        tables: final_tables,
        change_notes: final_notes,
        edl_deleted_names: deleted_names,
        edl_entity_lineage: Map.drop(data.edl_entity_lineage, MapSet.to_list(to_delete)),
        edl_values: Map.drop(data.edl_values, MapSet.to_list(to_delete)),
        edl_entity_scripts:
          Enum.reject(data.edl_entity_scripts, fn {id, _} -> MapSet.member?(to_delete, id) end),
        engine_timers:
          Enum.reject(data.engine_timers, fn t -> MapSet.member?(to_delete, t["owner"]) end)
    }
  end

  # -- Writing and removing ---------------------------------------------------

  @impl true
  def write(%__MODULE__{table: table}, %Component{name: name, columns: columns} = comp, rows) do
    if rows == [] do
      :ok
    else
      data = get_state!(table)

      case Map.fetch(data.tables, name) do
        :error ->
          {:error, Error.new(:unknown_component, "Component '#{name}' is not defined.")}

        {:ok, existing_rows} ->
          with {:ok, {next_rows, next_notes}} <-
                 apply_writes(
                   rows,
                   comp,
                   columns,
                   data.entities,
                   existing_rows,
                   data.change_notes
                 ) do
            next_data = %{
              data
              | tables: Map.put(data.tables, name, next_rows),
                change_notes: next_notes
            }

            put_state!(table, next_data)
            :ok
          end
      end
    end
  end

  defp apply_writes(rows, comp, columns, entities, table_rows, notes) do
    Enum.reduce_while(rows, {:ok, {table_rows, notes}}, fn {eid, values}, {:ok, {t_acc, n_acc}} ->
      if not MapSet.member?(entities, eid) do
        {:halt, {:error, Error.new(:unknown_entity, "Entity #{eid} does not exist.")}}
      else
        case build_row(comp.name, columns, values, entities) do
          {:ok, next_row} ->
            prev_row = Map.get(t_acc, eid)
            existed? = prev_row != nil
            changed? = not existed? or not row_equal?(columns, prev_row, next_row)
            updated_table = Map.put(t_acc, eid, next_row)

            case validate_unique(comp, updated_table, :constraint) do
              :ok ->
                next_notes =
                  if changed?, do: note_change(n_acc, eid, comp.name, existed?), else: n_acc

                {:cont, {:ok, {updated_table, next_notes}}}

              {:error, _} = err ->
                {:halt, err}
            end

          {:error, _} = err ->
            {:halt, err}
        end
      end
    end)
  end

  defp build_row(comp_name, columns, values, entities) do
    Enum.zip(columns, values)
    |> Enum.reduce_while({:ok, %{}}, fn {col, val}, {:ok, acc} ->
      if col.type == :eid and val != nil and not MapSet.member?(entities, val) do
        {:halt,
         {:error,
          Error.new(
            :constraint,
            "Component '#{comp_name}' references unknown entity #{inspect(val)}."
          )}}
      else
        {:cont, {:ok, Map.put(acc, col.name, val)}}
      end
    end)
  end

  @impl true
  def remove(%__MODULE__{table: table}, %Component{name: name}, eid) do
    data = get_state!(table)
    rows = Map.get(data.tables, name, %{})

    if Map.has_key?(rows, eid) do
      next_data = %{
        data
        | tables: Map.put(data.tables, name, Map.delete(rows, eid)),
          change_notes: note_change(data.change_notes, eid, name, true)
      }

      put_state!(table, next_data)
    end

    :ok
  end

  # -- Querying ---------------------------------------------------------------

  @impl true
  def select(%__MODULE__{table: table}, query, selected) do
    data = get_state!(table)

    candidates =
      case query.eids do
        nil ->
          MapSet.to_list(data.entities)

        eids ->
          eids
          |> Enum.uniq()
          |> Enum.filter(&MapSet.member?(data.entities, &1))
      end

    matched =
      Enum.filter(candidates, fn eid ->
        has_all_with?(data, eid, query.with) and
          matches_all_where?(data, query.components, eid, query.where)
      end)

    order_specs =
      Enum.map(query.order_by, fn {comp_name, prop, dir} ->
        comp = Map.get(query.components, comp_name) || Map.get(data.definitions, comp_name)
        col = Enum.find(comp.columns, &(&1.name == prop))
        {comp_name, prop, dir, col}
      end)

    sorted =
      Enum.sort(matched, fn a, b ->
        compare_eids(data, order_specs, a, b)
      end)

    limited =
      case query.limit do
        nil -> sorted
        n -> Enum.take(sorted, n)
      end

    Enum.map(limited, fn eid ->
      comp_data =
        Enum.reduce(selected, %{}, fn %Component{name: name}, acc ->
          case get_in(data.tables, [name, eid]) do
            nil -> acc
            row -> Map.put(acc, name, row)
          end
        end)

      {eid, comp_data}
    end)
  end

  defp has_all_with?(data, eid, with_names) do
    Enum.all?(with_names, fn name ->
      data.tables |> Map.get(name, %{}) |> Map.has_key?(eid)
    end)
  end

  defp matches_all_where?(data, comps, eid, conditions) do
    Enum.all?(conditions, fn {comp_name, prop, op, target} ->
      case get_in(data.tables, [comp_name, eid]) do
        nil ->
          false

        row ->
          comp = Map.get(comps, comp_name) || Map.get(data.definitions, comp_name)
          col = Enum.find(comp.columns, &(&1.name == prop))
          matches_condition?(col, op, Map.get(row, prop), target)
      end
    end)
  end

  defp matches_condition?(col, :==, actual, target), do: col_equal?(col, actual, target)
  defp matches_condition?(col, :!=, actual, target), do: not col_equal?(col, actual, target)

  defp matches_condition?(_col, op, nil, _target) when op in [:<, :<=, :>, :>=, :in], do: false
  defp matches_condition?(_col, op, _actual, nil) when op in [:<, :<=, :>, :>=], do: false

  defp matches_condition?(col, :<, actual, target), do: compare_values(col, actual, target) == :lt

  defp matches_condition?(col, :<=, actual, target),
    do: compare_values(col, actual, target) in [:lt, :eq]

  defp matches_condition?(col, :>, actual, target), do: compare_values(col, actual, target) == :gt

  defp matches_condition?(col, :>=, actual, target),
    do: compare_values(col, actual, target) in [:gt, :eq]

  defp matches_condition?(col, :in, actual, list) when is_list(list) do
    Enum.any?(list, fn item -> item != nil and col_equal?(col, actual, item) end)
  end

  defp compare_eids(_data, [], a, b), do: a <= b

  defp compare_eids(data, [{comp_name, prop, dir, col} | rest], a, b) do
    va = get_in(data.tables, [comp_name, a, prop])
    vb = get_in(data.tables, [comp_name, b, prop])

    case {va, vb} do
      {nil, nil} ->
        compare_eids(data, rest, a, b)

      {nil, _} ->
        dir == :asc

      {_, nil} ->
        dir == :desc

      _ ->
        case compare_values(col, va, vb) do
          :eq -> compare_eids(data, rest, a, b)
          :lt -> dir == :asc
          :gt -> dir == :desc
        end
    end
  end

  # -- Change sets ------------------------------------------------------------

  @impl true
  def take_changes(%__MODULE__{table: table}) do
    data = get_state!(table)

    notes =
      data.change_notes
      |> Enum.map(fn {{eid, name}, existed?} -> {eid, name, existed?} end)
      |> Enum.sort_by(fn {eid, name, _} -> {eid, name} end)

    put_state!(table, %{data | change_notes: %{}})
    notes
  end

  # -- Transactions -----------------------------------------------------------

  @impl true
  def begin(%__MODULE__{table: table}) do
    data = get_state!(table)
    stack = get_stack!(table)
    put_stack!(table, [{:tx, data} | stack])
    :ok
  end

  @impl true
  def commit(%__MODULE__{table: table}) do
    stack = get_stack!(table)
    put_stack!(table, pop_until_tx(stack))
    :ok
  end

  @impl true
  def rollback(%__MODULE__{table: table}) do
    stack = get_stack!(table)

    case find_tx(stack) do
      {:ok, snapshot, rest} ->
        put_state!(table, snapshot)
        put_stack!(table, rest)
        :ok

      :error ->
        # An outermost savepoint opened outside `begin` starts a transaction
        case List.last(stack) do
          {:savepoint, _name, snapshot} ->
            put_state!(table, snapshot)
            put_stack!(table, [])
            :ok

          _ ->
            {:error, Error.new(:memory, "No active transaction to roll back.")}
        end
    end
  end

  @impl true
  def savepoint(%__MODULE__{table: table}, name) do
    data = get_state!(table)
    stack = get_stack!(table)
    put_stack!(table, [{:savepoint, name, data} | stack])
    :ok
  end

  @impl true
  def release(%__MODULE__{table: table}, name) do
    case find_savepoint(get_stack!(table), name) do
      {:ok, _snapshot, rest} ->
        put_stack!(table, rest)
        :ok

      :error ->
        {:error, Error.new(:memory, "No savepoint named '#{name}'.")}
    end
  end

  @impl true
  def rollback_to(%__MODULE__{table: table}, name) do
    case find_savepoint(get_stack!(table), name) do
      {:ok, snapshot, rest} ->
        put_state!(table, snapshot)
        put_stack!(table, rest)
        :ok

      :error ->
        {:error, Error.new(:memory, "No savepoint named '#{name}'.")}
    end
  end

  defp pop_until_tx([]), do: []
  defp pop_until_tx([{:tx, _} | rest]), do: rest
  defp pop_until_tx([_ | rest]), do: pop_until_tx(rest)

  defp find_tx([]), do: :error
  defp find_tx([{:tx, snapshot} | rest]), do: {:ok, snapshot, rest}
  defp find_tx([_ | rest]), do: find_tx(rest)

  defp find_savepoint([], _name), do: :error
  defp find_savepoint([{:savepoint, name, snapshot} | rest], name), do: {:ok, snapshot, rest}
  defp find_savepoint([_ | rest], name), do: find_savepoint(rest, name)

  # -- Systems ----------------------------------------------------------------

  @impl true
  def system_runs(%__MODULE__{table: table}), do: get_state!(table).system_runs

  @impl true
  def record_system_run(%__MODULE__{table: table}, name, at) do
    data = get_state!(table)
    put_state!(table, %{data | system_runs: Map.put(data.system_runs, name, at)})
    :ok
  end

  # -- EDL history ------------------------------------------------------------

  @impl true
  def edl_ensure(%__MODULE__{table: table}) do
    _ = get_state!(table)
    :ok
  end

  @impl true
  def edl_hash(%__MODULE__{table: table}), do: get_state!(table).edl_hash

  @impl true
  def edl_put_hash(%__MODULE__{table: table}, hash) do
    data = get_state!(table)
    put_state!(table, %{data | edl_hash: hash})
    :ok
  end

  @impl true
  def edl_atom_names(%__MODULE__{table: table}) do
    Enum.map(get_state!(table).edl_atoms, & &1.name)
  end

  @impl true
  def edl_atom_lineage(%__MODULE__{table: table}, name) do
    Map.get(get_state!(table).edl_atom_map, name)
  end

  @impl true
  def edl_replace_atoms(%__MODULE__{table: table}, atoms) do
    data = get_state!(table)
    atom_map = Map.new(atoms, &{&1.name, &1.bases})
    put_state!(table, %{data | edl_atoms: atoms, edl_atom_map: atom_map})
    :ok
  end

  @impl true
  def edl_entity_lineage(%__MODULE__{table: table}, eid) do
    data = get_state!(table)
    if MapSet.member?(data.entities, eid), do: Map.get(data.edl_entity_lineage, eid, []), else: []
  end

  @impl true
  def edl_put_entity_lineage(%__MODULE__{table: table}, eid, bases) do
    data = get_state!(table)

    if MapSet.member?(data.entities, eid) do
      put_state!(table, %{data | edl_entity_lineage: Map.put(data.edl_entity_lineage, eid, bases)})
    end

    :ok
  end

  @impl true
  def edl_script_owners(%__MODULE__{table: table}) do
    data = get_state!(table)

    atom_owners =
      for %{name: name, src: src} <- data.edl_atoms, src != nil do
        %{kind: :atom, name: name, src: src}
      end

    entity_owners =
      for {eid, src} <- data.edl_entity_scripts, MapSet.member?(data.entities, eid) do
        %{kind: :entity, eid: eid, src: src}
      end

    atom_owners ++ entity_owners
  end

  @impl true
  def edl_sync_entity_scripts(%__MODULE__{table: table}, entries) do
    data = get_state!(table)
    mentioned = MapSet.new(entries, &elem(&1, 0))

    fresh =
      for {eid, src} <- entries, src != nil and MapSet.member?(data.entities, eid) do
        {eid, src}
      end

    surviving =
      Enum.filter(data.edl_entity_scripts, fn {eid, _} ->
        not MapSet.member?(mentioned, eid) and MapSet.member?(data.entities, eid)
      end)

    put_state!(table, %{data | edl_entity_scripts: fresh ++ surviving})
    :ok
  end

  @impl true
  def edl_deleted_names(%__MODULE__{table: table}), do: get_state!(table).edl_deleted_names

  @impl true
  def edl_put_deleted_name(%__MODULE__{table: table}, name, eid) do
    data = get_state!(table)
    put_state!(table, %{data | edl_deleted_names: Map.put(data.edl_deleted_names, name, eid)})
    :ok
  end

  @impl true
  def edl_delete_deleted_name(%__MODULE__{table: table}, name) do
    data = get_state!(table)
    put_state!(table, %{data | edl_deleted_names: Map.delete(data.edl_deleted_names, name)})
    :ok
  end

  @impl true
  def edl_values(%__MODULE__{table: table}, eid) do
    data = get_state!(table)
    if MapSet.member?(data.entities, eid), do: Map.get(data.edl_values, eid, %{}), else: %{}
  end

  @impl true
  def edl_replace_values(%__MODULE__{table: table}, eid, values) do
    data = get_state!(table)

    if MapSet.member?(data.entities, eid) do
      put_state!(table, %{data | edl_values: Map.put(data.edl_values, eid, values)})
    end

    :ok
  end

  # -- Engine state -----------------------------------------------------------

  @impl true
  def engine_ensure(%__MODULE__{table: table}) do
    _ = get_state!(table)
    :ok
  end

  @impl true
  def engine_world_time(%__MODULE__{table: table}), do: get_state!(table).engine_world_time

  @impl true
  def engine_put_world_time(%__MODULE__{table: table}, ms) do
    data = get_state!(table)
    put_state!(table, %{data | engine_world_time: ms})
    :ok
  end

  @impl true
  def engine_schedule_timer(%__MODULE__{table: table}, timer) do
    data = get_state!(table)
    id = :ets.update_counter(table, :next_timer_id, {2, 1})

    entry = %{
      "id" => id,
      "owner" => timer.owner,
      "script" => timer.script,
      "name" => timer.name,
      "at" => timer.at,
      "message" => timer.message,
      "args" => timer.args
    }

    timers =
      data.engine_timers
      |> Enum.reject(fn t ->
        t["owner"] == timer.owner and t["script"] == timer.script and t["name"] == timer.name
      end)
      |> Kernel.++([entry])

    put_state!(table, %{data | engine_timers: timers})
    {:ok, id}
  end

  @impl true
  def engine_cancel_timer(%__MODULE__{table: table}, owner, script, name) do
    data = get_state!(table)

    timers =
      Enum.reject(data.engine_timers, fn t ->
        t["owner"] == owner and t["script"] == script and t["name"] == name
      end)

    put_state!(table, %{data | engine_timers: timers})
    :ok
  end

  @impl true
  def engine_remove_timer(%__MODULE__{table: table}, id) do
    data = get_state!(table)
    timers = Enum.reject(data.engine_timers, &(&1["id"] == id))
    put_state!(table, %{data | engine_timers: timers})
    :ok
  end

  @impl true
  def engine_restore_timer(%__MODULE__{table: table}, timer) do
    data = get_state!(table)
    id = timer["id"]

    timers =
      data.engine_timers
      |> Enum.reject(fn t ->
        t["id"] == id or
          (t["owner"] == timer["owner"] and t["script"] == timer["script"] and
             t["name"] == timer["name"])
      end)
      |> Kernel.++([timer])

    put_state!(table, %{data | engine_timers: timers})

    [{:next_timer_id, cur}] = :ets.lookup(table, :next_timer_id)
    if id > cur, do: :ets.insert(table, {:next_timer_id, id})
    :ok
  end

  @impl true
  def engine_list_timers(%__MODULE__{table: table}, filter) do
    data = get_state!(table)

    filtered =
      Enum.filter(data.engine_timers, fn t ->
        Enum.all?(filter, fn
          {:due_at, at} -> t["at"] <= at
          {:id, id} -> t["id"] == id
          {:owner, owner} -> t["owner"] == owner
          {:script, script} -> t["script"] == script
        end)
      end)

    if Keyword.has_key?(filter, :due_at) do
      Enum.sort_by(filtered, &{&1["at"], &1["id"]})
    else
      Enum.sort_by(filtered, & &1["id"])
    end
  end

  @impl true
  def engine_next_timer_at(%__MODULE__{table: table}) do
    case get_state!(table).engine_timers do
      [] -> nil
      timers -> timers |> Enum.map(& &1["at"]) |> Enum.min()
    end
  end

  @impl true
  def engine_insert_waiting(%__MODULE__{table: table}, actor, input) do
    data = get_state!(table)
    id = :ets.update_counter(table, :next_waiting_id, {2, 1})
    put_state!(table, %{data | engine_waiting: data.engine_waiting ++ [{id, actor, input}]})
    {:ok, id}
  end

  @impl true
  def engine_delete_waiting(%__MODULE__{table: table}, id) do
    data = get_state!(table)
    waiting = Enum.reject(data.engine_waiting, fn {wid, _, _} -> wid == id end)
    put_state!(table, %{data | engine_waiting: waiting})
    :ok
  end

  @impl true
  def engine_list_waiting(%__MODULE__{table: table}) do
    Enum.map(get_state!(table).engine_waiting, fn {_id, actor, input} ->
      %{actor: actor, input: input}
    end)
  end

  @impl true
  def engine_take_waiting(%__MODULE__{table: table}) do
    data = get_state!(table)

    rows =
      Enum.map(data.engine_waiting, fn {_id, actor, input} -> %{actor: actor, input: input} end)

    put_state!(table, %{data | engine_waiting: []})
    rows
  end

  @impl true
  def engine_get_receipt(%__MODULE__{table: table}, key) do
    case Map.fetch(get_state!(table).engine_receipts, key) do
      {:ok, receipt} -> {:ok, receipt}
      :error -> :not_found
    end
  end

  @impl true
  def engine_put_receipt(%__MODULE__{table: table}, %{key: key} = receipt) do
    data = get_state!(table)
    put_state!(table, %{data | engine_receipts: Map.put(data.engine_receipts, key, receipt)})
    :ok
  end

  @impl true
  def engine_list_receipts(%__MODULE__{table: table}) do
    get_state!(table).engine_receipts
    |> Map.values()
    |> Enum.sort_by(& &1.key)
  end

  @impl true
  def engine_prune_receipts(%__MODULE__{table: table}, opts) do
    data = get_state!(table)
    key_set = if Keyword.has_key?(opts, :keys), do: MapSet.new(opts[:keys]), else: nil
    before = Keyword.get(opts, :before_world_time)

    {pruned, kept} =
      Enum.reduce(data.engine_receipts, {0, %{}}, fn {k, r}, {count, acc} ->
        key_match? = is_nil(key_set) or MapSet.member?(key_set, k)
        time_match? = is_nil(before) or r.world_time < before

        if key_match? and time_match? do
          {count + 1, acc}
        else
          {count, Map.put(acc, k, r)}
        end
      end)

    put_state!(table, %{data | engine_receipts: kept})
    {:ok, pruned}
  end

  # -- Host collections -------------------------------------------------------

  @impl true
  def host_collections(%__MODULE__{table: table}), do: get_state!(table).host_collections

  @impl true
  def host_define_collection(%__MODULE__{table: table}, name, key_type) do
    data = get_state!(table)

    next_data = %{
      data
      | host_collections: Map.put(data.host_collections, name, key_type),
        host_items: Map.put_new(data.host_items, name, %{})
    }

    put_state!(table, next_data)
    :ok
  end

  @impl true
  def host_get(%__MODULE__{table: table}, collection, _key_type, key) do
    data = get_state!(table)

    case data.host_items |> Map.get(collection, %{}) |> Map.fetch(key) do
      {:ok, value} -> {:ok, value}
      :error -> :not_found
    end
  end

  @impl true
  def host_put(%__MODULE__{table: table}, collection, _key_type, key, value) do
    data = get_state!(table)
    entries = data.host_items |> Map.get(collection, %{}) |> Map.put(key, value)
    put_state!(table, %{data | host_items: Map.put(data.host_items, collection, entries)})
    :ok
  end

  @impl true
  def host_delete(%__MODULE__{table: table}, collection, _key_type, key) do
    data = get_state!(table)
    entries = data.host_items |> Map.get(collection, %{}) |> Map.delete(key)
    put_state!(table, %{data | host_items: Map.put(data.host_items, collection, entries)})
    :ok
  end

  @impl true
  def host_scan(%__MODULE__{table: table}, collection, _key_type, opts) do
    data = get_state!(table)
    entries = Map.get(data.host_items, collection, %{})
    from_key = Keyword.get(opts, :from)
    to_key = Keyword.get(opts, :to)
    order = Keyword.get(opts, :order, :asc)
    limit = Keyword.get(opts, :limit)

    filtered =
      entries
      |> Enum.filter(fn {k, _v} ->
        (from_key == nil or k >= from_key) and (to_key == nil or k <= to_key)
      end)
      |> Enum.sort_by(&elem(&1, 0), order)

    if limit == nil, do: filtered, else: Enum.take(filtered, limit)
  end

  @impl true
  def host_count(%__MODULE__{table: table}, collection, _key_type) do
    get_state!(table).host_items |> Map.get(collection, %{}) |> map_size()
  end

  # -- Helpers ----------------------------------------------------------------

  defp get_state!(table), do: :ets.lookup_element(table, :state, 2)
  defp put_state!(table, data), do: :ets.insert(table, {:state, data})
  defp get_stack!(table), do: :ets.lookup_element(table, :stack, 2)
  defp put_stack!(table, stack), do: :ets.insert(table, {:stack, stack})

  defp note_change(notes, eid, name, existed?) do
    Map.put_new(notes, {eid, name}, existed?)
  end

  defp validate_unique(%Component{name: name, columns: columns}, rows, code) do
    Enum.reduce_while(columns, :ok, fn col, :ok ->
      if not col.unique do
        {:cont, :ok}
      else
        result =
          Enum.reduce_while(rows, MapSet.new(), fn {_eid, row}, seen ->
            case Map.get(row, col.name) do
              nil ->
                {:cont, seen}

              val ->
                key = unique_key(col, val)

                if MapSet.member?(seen, key) do
                  {:halt,
                   {:error,
                    Error.new(
                      code,
                      "Component '#{name}' column '#{col.name}' has duplicate unique value."
                    )}}
                else
                  {:cont, MapSet.put(seen, key)}
                end
            end
          end)

        case result do
          {:error, _} = err -> {:halt, err}
          _ -> {:cont, :ok}
        end
      end
    end)
  end

  defp validate_references(%Component{name: name, columns: columns}, rows, entities, code) do
    eid_cols = Enum.filter(columns, &(&1.type == :eid))

    if eid_cols == [] do
      :ok
    else
      Enum.reduce_while(rows, :ok, fn {eid, row}, :ok ->
        bad =
          Enum.find_value(eid_cols, fn col ->
            val = Map.get(row, col.name)

            if val != nil and not MapSet.member?(entities, val) do
              Error.new(
                code,
                "Component '#{name}' on entity #{eid} references unknown entity #{inspect(val)}."
              )
            end
          end)

        if bad, do: {:halt, {:error, bad}}, else: {:cont, :ok}
      end)
    end
  end

  defp ascii_lower(s) when is_binary(s) do
    for <<c <- s>>, into: <<>> do
      if c in ?A..?Z, do: <<c + 32>>, else: <<c>>
    end
  end

  defp col_equal?(%Column{case_insensitive: true}, a, b) when is_binary(a) and is_binary(b),
    do: ascii_lower(a) == ascii_lower(b)

  defp col_equal?(_col, a, b) when is_number(a) and is_number(b), do: a == b
  defp col_equal?(_col, a, b), do: a === b

  defp row_equal?(columns, a, b) do
    Enum.all?(columns, fn col ->
      col_equal?(col, Map.get(a, col.name), Map.get(b, col.name))
    end)
  end

  defp unique_key(%Column{case_insensitive: true}, val) when is_binary(val),
    do: {:ci, ascii_lower(val)}

  defp unique_key(_col, val) when is_number(val), do: {:num, val * 1.0}
  defp unique_key(_col, val), do: {:val, val}

  defp compare_values(%Column{case_insensitive: true}, a, b) when is_binary(a) and is_binary(b) do
    compare_ordered(ascii_lower(a), ascii_lower(b))
  end

  defp compare_values(_col, a, b), do: compare_ordered(a, b)

  defp compare_ordered(a, b) when a < b, do: :lt
  defp compare_ordered(a, b) when a > b, do: :gt
  defp compare_ordered(_a, _b), do: :eq
end
