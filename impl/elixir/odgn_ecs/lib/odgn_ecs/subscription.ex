defmodule OdgnEcs.Subscription do
  @moduledoc """
  Independent, pull-based Query subscriptions over committed Store state
  (`spec/store.md#query-subscriptions`, ADR 0018).

  Each subscription observes committed changes without touching the Store's
  Change set, coalesces repeated updates between pulls, and transitions to
  `{:resync_required, reason}` rather than silently dropping changes.

  The process that creates a subscription owns its ETS table until it calls
  `dispose/1` or exits. Serialise access through the World's Writer.
  """

  alias OdgnEcs.{Column, Condition, Error, Inspect, OrderTree}

  @opaque t :: %__MODULE__{table: :ets.tid(), cache: :ets.tid(), world: OdgnEcs.t()}
  defstruct [:table, :cache, :world]

  @type resync_reason :: :overflow | :world_replaced | :schema_changed | :unconfirmed_commit
  @type status :: :active | :resync_required | :disposed | :failed

  @type item :: %{
          id: OdgnEcs.eid(),
          lifetime: String.t(),
          components: %{String.t() => OdgnEcs.data()}
        }

  @type delta_entered :: %{
          id: OdgnEcs.eid(),
          lifetime: String.t(),
          index: non_neg_integer(),
          components: %{String.t() => OdgnEcs.data()}
        }

  @type delta_moved :: %{
          id: OdgnEcs.eid(),
          lifetime: String.t(),
          index: non_neg_integer()
        }

  @type delta_updated :: %{
          id: OdgnEcs.eid(),
          lifetime: String.t(),
          components: %{String.t() => OdgnEcs.data() | nil}
        }

  @type delta :: %{
          left: [Inspect.identity()],
          entered: [delta_entered()],
          moved: [delta_moved()],
          updated: [delta_updated()]
        }

  @type subscribe_result ::
          {:ok, t(), [item()]} | {:error, :busy | :unavailable | Error.t()}

  @type pull_result ::
          {:ok, delta()}
          | {:resync_required, resync_reason()}
          | {:error, :busy | :disposed | :unavailable | {:failed, String.t()} | Error.t()}

  @type resync_result ::
          {:ok, [item()]}
          | {:error, :busy | :disposed | :unavailable | {:failed, String.t()} | Error.t()}

  @max_safe 9_007_199_254_740_991

  defp valid_non_neg?(n), do: is_integer(n) and n >= 0 and n <= @max_safe

  # -- Public API -------------------------------------------------------------

  @doc """
  Subscribes to a Store query and optional projected Components (`:select`),
  returning the handle and initial detached ordered items.
  """
  @spec subscribe(OdgnEcs.t(), keyword()) :: subscribe_result()
  def subscribe(%OdgnEcs{} = world, opts \\ []) do
    with :ok <- Inspect.check_ready(world) do
      if world.cache == nil or :ets.info(world.cache) == :undefined do
        {:error, :unavailable}
      else
        config = validate_options!(opts)
        {plan, live_list, ets_rows, items} = read_baseline(world, config)
        table = :ets.new(:odgn_ecs_subscription, [:set, :public])

        try do
          {root_id, next_node_id} = write_baseline(table, live_list, ets_rows)
          handle = %__MODULE__{table: table, cache: world.cache, world: world}

          state = %{
            status: :active,
            resync_reason: nil,
            error_kind: nil,
            config: config,
            plan: plan,
            root_id: root_id,
            next_node_id: next_node_id,
            pending: %{},
            sort_key_changed: MapSet.new(),
            pending_bytes: 0,
            frames: []
          }

          :ets.insert(table, {:state, state})
          :ets.insert(world.cache, {:subscriptions, [handle | attached(world.cache)]})
          {:ok, handle, items}
        catch
          kind, reason ->
            :ets.delete(table)
            :erlang.raise(kind, reason, __STACKTRACE__)
        end
      end
    end
  catch
    {__MODULE__, :unavailable} -> {:error, :unavailable}
  end

  @doc "Returns the current lifecycle status of the subscription."
  @spec status(t()) :: status()
  def status(%__MODULE__{table: table}) do
    case :ets.lookup(table, :state) do
      [{:state, s}] -> s.status
      [] -> :disposed
    end
  rescue
    ArgumentError -> :disposed
  end

  @doc "Pulls the coalesced Query delta since the previous pull and advances the baseline."
  @spec pull(t()) :: pull_result()
  def pull(%__MODULE__{} = handle) do
    case read_state(handle) do
      :disposed ->
        {:error, :disposed}

      %{status: :disposed} ->
        {:error, :disposed}

      %{status: :failed, error_kind: kind} ->
        {:error, {:failed, kind}}

      s ->
        with :ok <- Inspect.check_ready(handle.world) do
          if handle.world.cache == nil or :ets.info(handle.world.cache) == :undefined do
            {:error, :unavailable}
          else
            case s.status do
              :resync_required ->
                {:resync_required, s.resync_reason}

              :active ->
                {delta, next_state} = build_and_advance_delta(handle.table, s)
                save(handle, next_state)
                {:ok, delta}
            end
          end
        end
    end
  end

  @doc "Re-validates and re-runs the query, resetting the baseline and returning fresh items."
  @spec resync(t()) :: resync_result()
  def resync(%__MODULE__{} = handle) do
    case read_state(handle) do
      :disposed ->
        {:error, :disposed}

      %{status: :disposed} ->
        {:error, :disposed}

      %{status: :failed, error_kind: kind} ->
        {:error, {:failed, kind}}

      s ->
        with :ok <- Inspect.check_ready(handle.world) do
          if handle.world.cache == nil or :ets.info(handle.world.cache) == :undefined do
            {:error, :unavailable}
          else
            # Compile and read every row before mutating ETS so a read failure
            # leaves the existing baseline and status completely intact.
            {plan, live_list, ets_rows, items} = read_baseline(handle.world, s.config)
            :ets.delete_all_objects(handle.table)
            {root_id, next_node_id} = write_baseline(handle.table, live_list, ets_rows)

            save(handle, %{
              s
              | status: :active,
                resync_reason: nil,
                plan: plan,
                root_id: root_id,
                next_node_id: next_node_id,
                pending: %{},
                sort_key_changed: MapSet.new(),
                pending_bytes: 0,
                frames: []
            })

            {:ok, items}
          end
        end
    end
  catch
    {__MODULE__, :unavailable} -> {:error, :unavailable}
  end

  @doc "Detaches and frees the subscription's state. Idempotent."
  @spec dispose(t()) :: :ok
  def dispose(%__MODULE__{} = handle) do
    detach_from_cache(handle)

    try do
      :ets.delete(handle.table)
    rescue
      ArgumentError -> :ok
    end

    :ok
  end

  # -- Store hooks (internal) -------------------------------------------------

  @doc false
  def boundary(world, event) do
    for handle <- attached(world.cache) do
      guard_hook(handle, fn s -> handle_boundary(world, handle, s, event) end)
    end

    :ok
  end

  @doc false
  def created(world, eid) do
    for handle <- attached(world.cache) do
      guard_hook(handle, fn s ->
        if s.status == :active and not replacing?(s) do
          case s.frames do
            [top | rest] ->
              save(handle, %{s | frames: [add_created_or_deleted(top, eid) | rest]})

            [] ->
              frame = add_created_or_deleted(new_frame(nil), eid)
              save(handle, apply_committed(world, handle.table, s, frame))
          end
        end
      end)
    end

    :ok
  end

  @doc false
  def defined(world, name) do
    for handle <- attached(world.cache) do
      guard_hook(handle, fn s ->
        if s.status == :active and not replacing?(s) and
             MapSet.member?(s.config.referenced, name) do
          case s.frames do
            [top | rest] ->
              save(handle, %{s | frames: [add_defined(top, name) | rest]})

            [] ->
              save(handle, require_resync(handle.table, s, :schema_changed))
          end
        end
      end)
    end

    :ok
  end

  @doc false
  def prepare(world, {:delete, id}) do
    case attached(world.cache) do
      [] ->
        []

      handles ->
        needing =
          for handle <- handles,
              s = read_state(handle),
              match?(%{status: :active}, s) and not replacing?(s) and not s.plan.impossible,
              do: {handle, s}

        case needing do
          [] ->
            []

          active_handles ->
            try do
              delete_info = collect_deletions(world, id)

              for {handle, _s} <- active_handles,
                  batch =
                    guard_hook(handle, fn s -> prepare_op(s, {:delete, id}, delete_info) end),
                  batch != nil,
                  do: {handle, batch}
            catch
              kind, reason ->
                err_kind = error_kind(kind, reason)
                for {handle, _s} <- active_handles, do: fail(handle, err_kind)
                []
            end
        end
    end
  end

  def prepare(world, operation) do
    case attached(world.cache) do
      [] ->
        []

      handles ->
        for handle <- handles,
            batch = guard_hook(handle, fn s -> prepare_op(s, operation, nil) end),
            batch != nil,
            do: {handle, batch}
    end
  end

  @doc false
  def complete(_world, []), do: :ok

  def complete(world, batches) do
    for {handle, batch} <- batches do
      guard_hook(handle, fn s ->
        if s.status == :active and not replacing?(s) do
          case s.frames do
            [top | rest] ->
              save(handle, %{s | frames: [merge_frame(batch, top) | rest]})

            [] ->
              save(handle, apply_committed(world, handle.table, s, batch))
          end
        end
      end)
    end

    :ok
  end

  # -- Hook internals ---------------------------------------------------------

  defp handle_boundary(_world, handle, _s, :close) do
    dispose(handle)
  end

  defp handle_boundary(world, handle, s, :unconfirmed) do
    handle_boundary(world, handle, s, {:unconfirmed, world.backend.in_transaction?(world.state)})
  end

  defp handle_boundary(world, handle, s, {:unconfirmed_release, name}) do
    handle_boundary(
      world,
      handle,
      s,
      {:unconfirmed_release, name, world.backend.in_transaction?(world.state)}
    )
  end

  defp handle_boundary(world, handle, s, {:unconfirmed_release, name, active}) do
    remaining = Enum.drop_while(s.frames, &(&1.name != {:savepoint, name}))

    if not active or match?([_outermost], remaining) do
      handle_boundary(world, handle, s, {:unconfirmed, active})
    end
  end

  defp handle_boundary(_world, handle, s, {:unconfirmed, active}) do
    if s.status == :active and not active do
      save(handle, require_resync(handle.table, s, :unconfirmed_commit))
    end
  end

  defp handle_boundary(_world, handle, s, {:open, name}) do
    if s.status == :active do
      save(handle, %{s | frames: [new_frame(name) | s.frames]})
    end
  end

  defp handle_boundary(_world, _handle, %{frames: []}, {action, _})
       when action in [:commit, :rollback],
       do: :ok

  defp handle_boundary(world, handle, s, {action, name}) do
    if s.status == :active do
      {inner, [target | rest]} =
        case name do
          :transaction -> Enum.split(s.frames, -1)
          {:savepoint, _} -> Enum.split_while(s.frames, &(&1.name != name))
        end

      cond do
        action == :rollback ->
          save(handle, %{s | frames: rest})

        target.name == :replacement ->
          save(handle, require_resync(handle.table, s, :world_replaced))

        true ->
          merged = Enum.reduce(inner, target, &merge_frame/2)

          if rest == [] do
            save(handle, apply_committed(world, handle.table, %{s | frames: []}, merged))
          else
            [parent | tail] = rest
            save(handle, %{s | frames: [merge_frame(merged, parent) | tail]})
          end
      end
    end
  end

  defp prepare_op(%{status: status}, _op, _del) when status != :active, do: nil

  defp prepare_op(s, op, delete_info) do
    cond do
      replacing?(s) ->
        nil

      s.plan.impossible ->
        nil

      true ->
        case op do
          {:write, component, rows} ->
            if MapSet.member?(s.plan.relevant, component.name) do
              %{
                new_frame(nil)
                | touched_components: MapSet.new([component.name]),
                  touched_eids: MapSet.new(rows, &elem(&1, 0))
              }
            end

          {:remove, id, name} ->
            if MapSet.member?(s.plan.relevant, name) do
              %{
                new_frame(nil)
                | touched_components: MapSet.new([name]),
                  touched_eids: MapSet.new([id])
              }
            end

          {:delete, _id} ->
            {deleted, nullified} = delete_info

            {touched_comps, touched_eids} =
              Enum.reduce(nullified, {MapSet.new(), MapSet.new()}, fn {holder, comp}, {cs, es} ->
                if MapSet.member?(s.plan.relevant, comp) do
                  {MapSet.put(cs, comp), MapSet.put(es, holder)}
                else
                  {cs, es}
                end
              end)

            %{
              new_frame(nil)
              | created_or_deleted: deleted,
                touched_components: touched_comps,
                touched_eids: touched_eids
            }
        end
    end
  end

  defp collect_deletions(world, id) do
    edges =
      for {name, definition} <- OdgnEcs.definitions(world),
          %{type: :eid, name: prop, on_delete: action} <- definition.columns,
          action in [:cascade, :nullify],
          do: {name, prop, action}

    do_collect_deletions(world, edges, [id], MapSet.new([id]), [])
  end

  defp do_collect_deletions(_world, _edges, [], deleted, nullified), do: {deleted, nullified}

  defp do_collect_deletions(world, edges, [target | queue], deleted, nullified) do
    {next_queue, next_deleted, next_nullified} =
      Enum.reduce(edges, {queue, deleted, nullified}, fn {name, prop, action}, {q, del, nul} ->
        holders = OdgnEcs.query(world, where: [{name, prop, target}])

        Enum.reduce(holders, {q, del, nul}, fn holder, {q_acc, d_acc, n_acc} ->
          case action do
            :cascade ->
              if MapSet.member?(d_acc, holder),
                do: {q_acc, d_acc, n_acc},
                else: {[holder | q_acc], MapSet.put(d_acc, holder), n_acc}

            :nullify ->
              {q_acc, d_acc, [{holder, name} | n_acc]}
          end
        end)
      end)

    do_collect_deletions(world, edges, next_queue, next_deleted, next_nullified)
  end

  # -- Option validation & compilation ----------------------------------------

  defp validate_options!(opts) when is_list(opts) do
    offset =
      case Keyword.fetch(opts, :offset) do
        {:ok, v} -> v
        :error -> 0
      end

    limit =
      case Keyword.fetch(opts, :limit) do
        {:ok, v} when is_integer(v) and v >= 0 and v <= @max_safe -> v
        {:ok, v} -> raise(ArgumentError, "Invalid subscription limit: #{inspect(v)}")
        :error -> nil
      end

    max_changes =
      case Keyword.fetch(opts, :max_changes) do
        {:ok, v} -> v
        :error -> 1_000
      end

    max_bytes =
      case Keyword.fetch(opts, :max_bytes) do
        {:ok, v} -> v
        :error -> 1_048_576
      end

    raw_select =
      case Keyword.fetch(opts, :select) do
        {:ok, v} -> v
        :error -> []
      end

    unless valid_non_neg?(offset),
      do: raise(ArgumentError, "Invalid subscription offset: #{inspect(offset)}")

    unless is_nil(limit) or offset + limit <= @max_safe,
      do: raise(ArgumentError, "Invalid subscription limit: #{inspect(limit)}")

    unless valid_non_neg?(max_changes) and max_changes >= 1,
      do: raise(ArgumentError, "Invalid subscription max_changes: #{inspect(max_changes)}")

    unless valid_non_neg?(max_bytes),
      do: raise(ArgumentError, "Invalid subscription max_bytes: #{inspect(max_bytes)}")

    unless is_list(raw_select) and Enum.all?(raw_select, &is_binary/1),
      do: raise(ArgumentError, "Invalid subscription select: expected list of strings")

    query_opts = Keyword.take(opts, [:with, :where, :eids, :order_by])

    referenced =
      (Keyword.get(opts, :with, []) ++
         extract_tuple_names(Keyword.get(opts, :where, [])) ++
         extract_tuple_names(List.wrap(Keyword.get(opts, :order_by, []))) ++
         raw_select)
      |> MapSet.new()

    %{
      query_opts: query_opts,
      raw_select: Enum.uniq(raw_select),
      referenced: referenced,
      offset: offset,
      limit: limit,
      max_changes: max_changes,
      max_bytes: max_bytes
    }
  end

  defp validate_options!(_opts), do: raise(ArgumentError, "Invalid subscription options")

  defp extract_tuple_names(list) when is_list(list) do
    for item <- list, is_tuple(item) and tuple_size(item) >= 1 and is_binary(elem(item, 0)) do
      elem(item, 0)
    end
  end

  defp extract_tuple_names(_), do: []

  defp compile_plan(world, config) do
    select_defs =
      config.raw_select
      |> Enum.map(&OdgnEcs.component(world, &1))
      |> Enum.reject(&is_nil/1)

    select_names = Enum.map(select_defs, & &1.name)

    case OdgnEcs.normalise_query(world, config.query_opts) do
      nil ->
        %{
          impossible: true,
          eids_filter: eids_filter(Keyword.get(config.query_opts, :eids)),
          with_names: [],
          where: [],
          order_specs: [],
          fetch_names: [],
          select_defs: select_defs,
          select_names: select_names,
          relevant: MapSet.new(),
          cmp: &compare_by_id/2
        }

      q ->
        order_specs =
          Enum.map(q.order_by, fn {name, prop, dir} ->
            comp = Map.fetch!(q.components, name)
            col = Enum.find(comp.columns, &(&1.name == prop))

            if col.type in [:json, :array] do
              raise ArgumentError,
                    "Query subscription order_by cannot sort on #{col.type} property '#{name}.#{prop}'."
            end

            {name, prop, dir, col}
          end)

        where_specs =
          Enum.map(q.where, fn {name, prop, op, val} ->
            comp = Map.fetch!(q.components, name)
            col = Enum.find(comp.columns, &(&1.name == prop))
            {name, prop, op, val, col}
          end)

        fetch_names = Enum.uniq(q.with ++ Enum.map(order_specs, &elem(&1, 0)) ++ select_names)
        relevant = MapSet.new(fetch_names)

        %{
          impossible: false,
          eids_filter: eids_filter(q.eids),
          with_names: q.with,
          where: where_specs,
          order_specs: order_specs,
          fetch_names: fetch_names,
          select_defs: select_defs,
          select_names: select_names,
          relevant: relevant,
          cmp: make_comparator(order_specs)
        }
    end
  end

  defp eids_filter(nil), do: nil
  defp eids_filter(list), do: MapSet.new(list)

  defp read_baseline(world, config) do
    plan = compile_plan(world, config)

    if plan.impossible do
      {plan, [], [], []}
    else
      fetch_names = Enum.uniq(Enum.map(plan.order_specs, &elem(&1, 0)) ++ plan.select_names)
      rows = OdgnEcs.select(world, fetch_names, config.query_opts)

      start_idx = config.offset
      end_idx = if config.limit == nil, do: length(rows), else: start_idx + config.limit

      {live_rev, items_rev, ets_rows, _idx} =
        Enum.reduce(rows, {[], [], [], 0}, fn {id, data_map}, {l_acc, i_acc, e_acc, idx} ->
          lt = lifetime!(world, id)

          sort_key =
            Enum.map(plan.order_specs, fn {name, prop, _, _} ->
              case Map.get(data_map, name) do
                nil -> nil
                comp_data -> Map.get(comp_data, prop)
              end
            end)

          live_entry = %{id: id, lifetime: lt, sort_key: sort_key}
          e_acc = [{{:live, id}, live_entry} | e_acc]

          if idx >= start_idx and idx < end_idx do
            projected = Map.take(data_map, plan.select_names)
            base_entry = %{id: id, lifetime: lt, sort_key: sort_key, components: projected}
            item = %{id: id, lifetime: lt, components: projected}
            {[live_entry | l_acc], [item | i_acc], [{{:base, id}, base_entry} | e_acc], idx + 1}
          else
            {[live_entry | l_acc], i_acc, e_acc, idx + 1}
          end
        end)

      {plan, Enum.reverse(live_rev), ets_rows, Enum.reverse(items_rev)}
    end
  end

  defp write_baseline(_table, [], []), do: {nil, 1}

  defp write_baseline(table, live_list, ets_rows) do
    if ets_rows != [], do: :ets.insert(table, ets_rows)
    OrderTree.from_sorted(table, live_list, 1)
  end

  # -- Per-entity ETS accessors -----------------------------------------------

  defp get_live(table, id) do
    case :ets.lookup(table, {:live, id}) do
      [{_, entry}] -> entry
      [] -> nil
    end
  end

  defp put_live(table, id, entry), do: :ets.insert(table, {{:live, id}, entry})
  defp delete_live(table, id), do: :ets.delete(table, {:live, id})

  defp get_base(table, id) do
    case :ets.lookup(table, {:base, id}) do
      [{_, entry}] -> entry
      [] -> nil
    end
  end

  defp put_base(table, id, entry), do: :ets.insert(table, {{:base, id}, entry})
  defp delete_base(table, id), do: :ets.delete(table, {:base, id})
  defp has_base?(table, id), do: :ets.member(table, {:base, id})

  # -- Incremental commit application -----------------------------------------

  defp apply_committed(world, table, s, frame) do
    cond do
      Enum.any?(frame.defined_components, &MapSet.member?(s.config.referenced, &1)) ->
        require_resync(table, s, :schema_changed)

      s.plan.impossible ->
        s

      true ->
        candidates = collect_candidates(s.plan, frame)

        if MapSet.size(candidates) == 0 do
          s
        else
          fetched =
            world
            |> OdgnEcs.select(s.plan.fetch_names, eids: MapSet.to_list(candidates))
            |> Map.new()

          {s, window_affected} = update_live_tree(world, table, s, candidates, fetched)

          s =
            Enum.reduce(window_affected, s, fn id, acc ->
              reconcile_window_entity(world, table, acc, id, fetched)
            end)

          check_budget(table, s)
        end
    end
  end

  defp collect_candidates(plan, frame) do
    base = filter_eids(frame.created_or_deleted, plan.eids_filter)

    if Enum.any?(frame.touched_components, &MapSet.member?(plan.relevant, &1)) do
      MapSet.union(base, filter_eids(frame.touched_eids, plan.eids_filter))
    else
      base
    end
  end

  defp filter_eids(set, nil), do: set
  defp filter_eids(set, allowed), do: MapSet.intersection(set, allowed)

  defp update_live_tree(world, table, s, candidates, fetched) do
    offset = s.config.offset
    limit = s.config.limit
    end_idx = if limit == nil, do: nil, else: offset + limit
    cmp = s.plan.cmp

    Enum.reduce(candidates, {s, MapSet.new()}, fn id, {acc, affected} ->
      prev = get_live(table, id)
      next = evaluate_fetched(world, acc.plan, id, Map.get(fetched, id))

      if prev != nil and next != nil and prev.lifetime == next.lifetime and
           sort_keys_equal?(acc.plan.order_specs, prev.sort_key, next.sort_key) do
        rank = OrderTree.rank(table, acc.root_id, prev, cmp)

        affected =
          if rank_in_window?(rank, offset, end_idx) or has_base?(table, id),
            do: MapSet.put(affected, id),
            else: affected

        {acc, affected}
      else
        {acc, affected} =
          if prev != nil do
            old_rank = OrderTree.rank(table, acc.root_id, prev, cmp)
            root = OrderTree.delete(table, acc.root_id, prev, cmp)
            delete_live(table, id)
            acc = %{acc | root_id: root}

            affected =
              cond do
                old_rank < offset ->
                  affected
                  |> add_at(table, root, offset - 1)
                  |> maybe_add_at(table, root, end_idx, limit, -1)

                end_idx == nil or old_rank < end_idx ->
                  affected
                  |> MapSet.put(id)
                  |> maybe_add_at(table, root, end_idx, limit, -1)

                true ->
                  affected
              end

            {acc, affected}
          else
            {acc, affected}
          end

        if next != nil do
          {root, next_nid} = OrderTree.insert(table, acc.root_id, next, cmp, acc.next_node_id)
          put_live(table, id, next)
          acc = %{acc | root_id: root, next_node_id: next_nid}
          new_rank = OrderTree.rank(table, root, next, cmp)

          affected =
            cond do
              new_rank < offset ->
                affected
                |> add_at(table, root, offset)
                |> maybe_add_at(table, root, end_idx, limit, 0)

              end_idx == nil or new_rank < end_idx ->
                affected
                |> MapSet.put(id)
                |> maybe_add_at(table, root, end_idx, limit, 0)

              true ->
                affected
            end

          {acc, affected}
        else
          {acc, affected}
        end
      end
    end)
  end

  defp add_at(affected, table, root, idx) when idx >= 0 do
    case OrderTree.at(table, root, idx) do
      nil -> affected
      entry -> MapSet.put(affected, entry.id)
    end
  end

  defp add_at(affected, _table, _root, _idx), do: affected

  defp maybe_add_at(affected, table, root, end_idx, limit, delta)
       when not is_nil(end_idx) and limit > 0 do
    add_at(affected, table, root, end_idx + delta)
  end

  defp maybe_add_at(affected, _table, _root, _end_idx, _limit, _delta), do: affected

  defp evaluate_fetched(_world, _plan, _id, nil), do: nil

  defp evaluate_fetched(world, plan, id, data_map) do
    with_ok = Enum.all?(plan.with_names, &Map.has_key?(data_map, &1))

    where_ok =
      with_ok and
        Enum.all?(plan.where, fn {name, prop, op, target, col} ->
          case Map.get(data_map, name) do
            nil -> false
            comp_data -> Condition.matches?(col, op, Map.get(comp_data, prop), target)
          end
        end)

    if where_ok do
      sort_key =
        Enum.map(plan.order_specs, fn {name, prop, _, _} ->
          case Map.get(data_map, name) do
            nil -> nil
            comp_data -> Map.get(comp_data, prop)
          end
        end)

      %{id: id, lifetime: lifetime!(world, id), sort_key: sort_key}
    else
      nil
    end
  end

  defp read_projected(_world, %{select_names: []}, _id, _fetched), do: %{}

  defp read_projected(world, %{select_names: names}, id, fetched) do
    case Map.fetch(fetched, id) do
      {:ok, data_map} ->
        Map.take(data_map, names)

      :error ->
        case OdgnEcs.select(world, names, eids: [id]) do
          [{^id, data}] -> data
          _ -> %{}
        end
    end
  end

  defp rank_in_window?(nil, _offset, _end_idx), do: false
  defp rank_in_window?(rank, offset, _end_idx) when rank < offset, do: false

  defp rank_in_window?(rank, _offset, end_idx) when not is_nil(end_idx) and rank >= end_idx,
    do: false

  defp rank_in_window?(_rank, _offset, _end_idx), do: true

  defp reconcile_window_entity(world, table, s, id, fetched) do
    base = get_base(table, id)
    live = get_live(table, id)
    offset = s.config.offset
    end_idx = if s.config.limit == nil, do: nil, else: offset + s.config.limit

    in_win =
      live != nil and s.config.limit != 0 and
        rank_in_window?(OrderTree.rank(table, s.root_id, live, s.plan.cmp), offset, end_idx)

    cond do
      base == nil and not in_win ->
        s
        |> set_pending(id, nil)
        |> delete_sk_changed(id)

      base != nil and not in_win ->
        s
        |> delete_sk_changed(id)
        |> set_pending(id, %{kind: :left, old_lifetime: base.lifetime, bytes: 0})

      base == nil and in_win ->
        components = read_projected(world, s.plan, id, fetched)

        s
        |> delete_sk_changed(id)
        |> set_pending(id, %{
          kind: :entered,
          lifetime: live.lifetime,
          sort_key: live.sort_key,
          components: components,
          bytes: map_payload_bytes(components)
        })

      base.lifetime != live.lifetime ->
        components = read_projected(world, s.plan, id, fetched)

        s
        |> delete_sk_changed(id)
        |> set_pending(id, %{
          kind: :replaced,
          old_lifetime: base.lifetime,
          lifetime: live.lifetime,
          sort_key: live.sort_key,
          components: components,
          bytes: map_payload_bytes(components)
        })

      true ->
        components = read_projected(world, s.plan, id, fetched)
        sk_changed = not sort_keys_equal?(s.plan.order_specs, base.sort_key, live.sort_key)

        s =
          if sk_changed,
            do: %{s | sort_key_changed: MapSet.put(s.sort_key_changed, id)},
            else: delete_sk_changed(s, id)

        diff = diff_components(s.plan.select_defs, base.components, components)

        if map_size(diff) > 0 do
          set_pending(s, id, %{
            kind: :updated,
            lifetime: live.lifetime,
            sort_key: live.sort_key,
            components: components,
            diff: diff,
            bytes: map_payload_bytes(diff)
          })
        else
          set_pending(s, id, nil)
        end
    end
  end

  defp delete_sk_changed(s, id) do
    %{s | sort_key_changed: MapSet.delete(s.sort_key_changed, id)}
  end

  defp set_pending(s, id, entry) do
    prev_bytes =
      case Map.get(s.pending, id) do
        nil -> 0
        prev -> prev.bytes
      end

    case entry do
      nil ->
        %{s | pending: Map.delete(s.pending, id), pending_bytes: s.pending_bytes - prev_bytes}

      next ->
        %{
          s
          | pending: Map.put(s.pending, id, next),
            pending_bytes: s.pending_bytes - prev_bytes + next.bytes
        }
    end
  end

  defp diff_components(select_defs, base_map, curr_map) do
    Enum.reduce(select_defs, %{}, fn comp, acc ->
      prev = Map.get(base_map, comp.name)
      next = Map.get(curr_map, comp.name)

      cond do
        prev == nil and next == nil ->
          acc

        prev != nil and next == nil ->
          Map.put(acc, comp.name, nil)

        prev == nil and next != nil ->
          Map.put(acc, comp.name, next)

        not component_equal?(comp, prev, next) ->
          Map.put(acc, comp.name, next)

        true ->
          acc
      end
    end)
  end

  defp component_equal?(comp, a, b) do
    Enum.all?(comp.columns, fn col ->
      Condition.matches?(col, :==, Map.get(a, col.name), Map.get(b, col.name))
    end)
  end

  # -- Inversion-based moved calculation (O((|K| + |entered|) log N)) ---------

  defp compute_moved(_table, %{plan: %{order_specs: []}}), do: []

  defp compute_moved(table, s) do
    if MapSet.size(s.sort_key_changed) == 0 do
      []
    else
      offset = s.config.offset
      tree_size = OrderTree.size(table, s.root_id)

      end_idx =
        if s.config.limit == nil, do: tree_size, else: min(tree_size, offset + s.config.limit)

      cmp = s.plan.cmp

      k_list =
        for id <- s.sort_key_changed,
            live = get_live(table, id),
            base = get_base(table, id),
            live != nil and base != nil and live.lifetime == base.lifetime,
            rank = OrderTree.rank(table, s.root_id, live, cmp),
            rank != nil and rank >= offset and rank < end_idx do
          %{id: id, lifetime: live.lifetime, rank: rank, base: base}
        end
        |> Enum.sort_by(& &1.rank)

      if k_list == [] do
        []
      else
        inverted = MapSet.new()
        inverted = check_k_left_to_right(k_list, cmp, inverted)
        inverted = check_k_right_to_left(Enum.reverse(k_list), cmp, inverted)
        inverted = check_left_u(k_list, table, s, offset, cmp, inverted)
        inverted = check_right_u(Enum.reverse(k_list), table, s, end_idx, cmp, inverted)

        for item <- k_list, MapSet.member?(inverted, item.id) do
          %{id: item.id, lifetime: item.lifetime, index: item.rank - offset}
        end
      end
    end
  end

  defp check_k_left_to_right([first | rest], cmp, inverted) do
    {_, inv} =
      Enum.reduce(rest, {first.base, inverted}, fn item, {max_base, acc} ->
        if cmp.(item.base, max_base) == :lt,
          do: {max_base, MapSet.put(acc, item.id)},
          else: {item.base, acc}
      end)

    inv
  end

  defp check_k_right_to_left([first | rest], cmp, inverted) do
    {_, inv} =
      Enum.reduce(rest, {first.base, inverted}, fn item, {min_base, acc} ->
        if cmp.(item.base, min_base) == :gt,
          do: {min_base, MapSet.put(acc, item.id)},
          else: {item.base, acc}
      end)

    inv
  end

  defp unmoved_survivor(table, s, entry) do
    if MapSet.member?(s.sort_key_changed, entry.id) do
      nil
    else
      case get_base(table, entry.id) do
        %{lifetime: lt} = base when lt == entry.lifetime -> base
        _ -> nil
      end
    end
  end

  defp check_left_u(k_list, table, s, offset, cmp, inverted) do
    {_, _, inv} =
      Enum.reduce(k_list, {nil, offset - 1, inverted}, fn item, {last_u, prev_rank, acc} ->
        found_u = scan_left_u(table, s, item.rank - 1, prev_rank, last_u)

        acc =
          if found_u != nil and cmp.(item.base, found_u) == :lt,
            do: MapSet.put(acc, item.id),
            else: acc

        {found_u, item.rank, acc}
      end)

    inv
  end

  defp scan_left_u(_table, _s, r, stop, fallback) when r <= stop, do: fallback

  defp scan_left_u(table, s, r, stop, fallback) do
    case unmoved_survivor(table, s, OrderTree.at(table, s.root_id, r)) do
      nil -> scan_left_u(table, s, r - 1, stop, fallback)
      u -> u
    end
  end

  defp check_right_u(k_rev, table, s, end_idx, cmp, inverted) do
    {_, _, inv} =
      Enum.reduce(k_rev, {nil, end_idx, inverted}, fn item, {last_u, next_rank, acc} ->
        found_u = scan_right_u(table, s, item.rank + 1, next_rank, last_u)

        acc =
          if found_u != nil and cmp.(item.base, found_u) == :gt,
            do: MapSet.put(acc, item.id),
            else: acc

        {found_u, item.rank, acc}
      end)

    inv
  end

  defp scan_right_u(_table, _s, r, stop, fallback) when r >= stop, do: fallback

  defp scan_right_u(table, s, r, stop, fallback) do
    case unmoved_survivor(table, s, OrderTree.at(table, s.root_id, r)) do
      nil -> scan_right_u(table, s, r + 1, stop, fallback)
      u -> u
    end
  end

  # -- Budget & pull/advance --------------------------------------------------

  defp check_budget(table, s) do
    cond do
      s.pending_bytes > s.config.max_bytes ->
        require_resync(table, s, :overflow)

      map_size(s.pending) > s.config.max_changes ->
        require_resync(table, s, :overflow)

      MapSet.size(s.sort_key_changed) > 0 ->
        moved = compute_moved(table, s)
        extra = Enum.count(moved, &(not Map.has_key?(s.pending, &1.id)))

        if map_size(s.pending) + extra > s.config.max_changes,
          do: require_resync(table, s, :overflow),
          else: s

      true ->
        s
    end
  end

  defp build_and_advance_delta(table, s) do
    offset = s.config.offset
    cmp = s.plan.cmp
    moved = compute_moved(table, s)

    {left, entered, updated} =
      Enum.reduce(s.pending, {[], [], []}, fn {id, entry}, {l, e, u} ->
        case entry do
          %{kind: :left, old_lifetime: lt} ->
            {[%{id: id, lifetime: lt} | l], e, u}

          %{kind: :entered, lifetime: lt, components: comps} ->
            rank = OrderTree.rank(table, s.root_id, get_live(table, id), cmp)
            {l, [%{id: id, lifetime: lt, index: rank - offset, components: comps} | e], u}

          %{kind: :replaced, old_lifetime: old_lt, lifetime: lt, components: comps} ->
            rank = OrderTree.rank(table, s.root_id, get_live(table, id), cmp)

            {[%{id: id, lifetime: old_lt} | l],
             [%{id: id, lifetime: lt, index: rank - offset, components: comps} | e], u}

          %{kind: :updated, lifetime: lt, diff: diff} ->
            {l, e, [%{id: id, lifetime: lt, components: diff} | u]}
        end
      end)

    delta = %{
      left: Enum.sort_by(left, & &1.id),
      entered: Enum.sort_by(entered, & &1.index),
      moved: moved,
      updated: Enum.sort_by(updated, & &1.id)
    }

    Enum.each(s.pending, fn {id, entry} ->
      case entry do
        %{kind: :left} ->
          delete_base(table, id)

        %{lifetime: lt, sort_key: sk, components: comps} ->
          put_base(table, id, %{id: id, lifetime: lt, sort_key: sk, components: comps})
      end
    end)

    Enum.each(s.sort_key_changed, fn id ->
      case {get_base(table, id), get_live(table, id)} do
        {%{lifetime: lt} = b, %{lifetime: lt, sort_key: sk}} ->
          put_base(table, id, %{b | sort_key: sk})

        _ ->
          :ok
      end
    end)

    next_state = %{
      s
      | pending: %{},
        sort_key_changed: MapSet.new(),
        pending_bytes: 0
    }

    {delta, next_state}
  end

  # -- Sort-key comparators ---------------------------------------------------

  defp compare_by_id(%{id: a}, %{id: b}) when a < b, do: :lt
  defp compare_by_id(%{id: a}, %{id: b}) when a > b, do: :gt
  defp compare_by_id(_, _), do: :eq

  defp make_comparator([]), do: &compare_by_id/2

  defp make_comparator(order_specs) do
    fn a, b -> compare_entries(order_specs, a.sort_key, b.sort_key, a.id, b.id) end
  end

  defp compare_entries([], [], [], id_a, id_b) when id_a < id_b, do: :lt
  defp compare_entries([], [], [], id_a, id_b) when id_a > id_b, do: :gt
  defp compare_entries([], [], [], _id_a, _id_b), do: :eq

  defp compare_entries([{_, _, dir, col} | specs], [va | rest_a], [vb | rest_b], id_a, id_b) do
    case compare_order_values(col, dir, va, vb) do
      :eq -> compare_entries(specs, rest_a, rest_b, id_a, id_b)
      ord -> ord
    end
  end

  defp sort_keys_equal?([], [], []), do: true

  defp sort_keys_equal?([{_, _, dir, col} | specs], [va | rest_a], [vb | rest_b]) do
    compare_order_values(col, dir, va, vb) == :eq and sort_keys_equal?(specs, rest_a, rest_b)
  end

  defp compare_order_values(_col, _dir, nil, nil), do: :eq
  defp compare_order_values(_col, :asc, nil, _), do: :lt
  defp compare_order_values(_col, :desc, nil, _), do: :gt
  defp compare_order_values(_col, :asc, _, nil), do: :gt
  defp compare_order_values(_col, :desc, _, nil), do: :lt

  defp compare_order_values(col, dir, a, b) do
    va = fold_order(col, a)
    vb = fold_order(col, b)

    ord =
      cond do
        va < vb -> :lt
        va > vb -> :gt
        true -> :eq
      end

    case {dir, ord} do
      {:desc, :lt} -> :gt
      {:desc, :gt} -> :lt
      {_, o} -> o
    end
  end

  defp fold_order(%Column{case_insensitive: true}, v) when is_binary(v),
    do: String.downcase(v, :ascii)

  defp fold_order(_col, v), do: v

  # -- Helpers & ETS management -----------------------------------------------

  defp new_frame(name) do
    %{
      name: name,
      created_or_deleted: MapSet.new(),
      touched_components: MapSet.new(),
      touched_eids: MapSet.new(),
      defined_components: MapSet.new()
    }
  end

  defp add_created_or_deleted(frame, eid),
    do: %{frame | created_or_deleted: MapSet.put(frame.created_or_deleted, eid)}

  defp add_defined(frame, name),
    do: %{frame | defined_components: MapSet.put(frame.defined_components, name)}

  defp merge_frame(child, parent) do
    %{
      parent
      | created_or_deleted: MapSet.union(parent.created_or_deleted, child.created_or_deleted),
        touched_components: MapSet.union(parent.touched_components, child.touched_components),
        touched_eids: MapSet.union(parent.touched_eids, child.touched_eids),
        defined_components: MapSet.union(parent.defined_components, child.defined_components)
    }
  end

  defp replacing?(s), do: Enum.any?(s.frames, &(&1.name == :replacement))

  defp clear_buffers(table, s) do
    :ets.delete_all_objects(table)

    %{
      s
      | root_id: nil,
        next_node_id: 1,
        pending: %{},
        sort_key_changed: MapSet.new(),
        pending_bytes: 0,
        frames: []
    }
  end

  defp require_resync(table, %{status: :active} = s, reason) do
    clear_buffers(table, %{s | status: :resync_required, resync_reason: reason})
  end

  defp require_resync(_table, s, _reason), do: s

  defp map_payload_bytes(map) do
    Enum.reduce(map, 0, fn
      {_k, nil}, acc -> acc
      {_k, v}, acc -> acc + byte_size(JSON.encode!(v))
    end)
  end

  defp lifetime!(world, id) do
    case OdgnEcs.entity_generation(world, id) do
      {:ok, gen} -> Inspect.identity(world, id, gen).lifetime
      :error -> throw({__MODULE__, :unavailable})
    end
  end

  defp attached(nil), do: []

  defp attached(cache) do
    :ets.lookup_element(cache, :subscriptions, 2, [])
  rescue
    ArgumentError -> []
  end

  defp read_state(%__MODULE__{table: table}) do
    case :ets.lookup(table, :state) do
      [{:state, s}] -> s
      [] -> :disposed
    end
  rescue
    ArgumentError -> :disposed
  end

  defp save(%__MODULE__{table: table}, state) do
    :ets.insert(table, {:state, state})
    :ok
  end

  defp detach_from_cache(%__MODULE__{cache: cache} = handle) do
    if cache != nil do
      :ets.insert(cache, {:subscriptions, List.delete(attached(cache), handle)})
    end

    :ok
  rescue
    ArgumentError -> :ok
  end

  # Neither a dead table owner nor an error inside one subscription can
  # interfere with gameplay commits or sibling subscriptions.
  defp guard_hook(handle, fun) do
    case read_state(handle) do
      :disposed ->
        detach_from_cache(handle)
        nil

      %{status: status} = s when status in [:active, :resync_required] ->
        fun.(s)

      _ ->
        nil
    end
  catch
    kind, reason ->
      fail(handle, error_kind(kind, reason))
      nil
  end

  defp fail(handle, kind) do
    detach_from_cache(handle)

    case read_state(handle) do
      %{status: status} = s when status in [:active, :resync_required] ->
        save(
          handle,
          clear_buffers(handle.table, %{s | status: :failed, resync_reason: nil, error_kind: kind})
        )

      _ ->
        :ok
    end
  rescue
    ArgumentError -> :ok
  end

  defp error_kind(:error, %{__exception__: true, __struct__: mod}) when is_atom(mod),
    do: Atom.to_string(mod)

  defp error_kind(:error, :badarith), do: "ArithmeticError"
  defp error_kind(:error, :badarg), do: "ArgumentError"
  defp error_kind(kind, _), do: Atom.to_string(kind)
end
