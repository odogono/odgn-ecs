defmodule OdgnEcs.SubscriptionTest do
  use ExUnit.Case, async: false

  alias OdgnEcs.{Column, Component, Inspect, Mnesia, Subscription}

  defp hp_comp, do: %Component{name: "hp", columns: [%Column{name: "v", type: :int}]}
  defp score_comp, do: %Component{name: "score", columns: [%Column{name: "v", type: :int}]}
  defp pos_comp, do: %Component{name: "pos", columns: [%Column{name: "x", type: :int}]}
  defp tag_comp, do: %Component{name: "tag", columns: [%Column{name: "v", type: :string}]}

  defp apply_delta(client, delta) do
    remove_keys =
      MapSet.new(
        Enum.map(delta.left, &{&1.id, &1.lifetime}) ++
          Enum.map(delta.moved, &{&1.id, &1.lifetime})
      )

    moved_keys = MapSet.new(delta.moved, &{&1.id, &1.lifetime})

    {kept_rev, moved_map} =
      Enum.reduce(client, {[], %{}}, fn item, {k_acc, m_acc} ->
        key = {item.id, item.lifetime}

        if MapSet.member?(remove_keys, key) do
          m_acc = if MapSet.member?(moved_keys, key), do: Map.put(m_acc, key, item), else: m_acc
          {k_acc, m_acc}
        else
          {[item | k_acc], m_acc}
        end
      end)

    kept = Enum.reverse(kept_rev)

    inserts =
      (Enum.map(delta.entered, fn e ->
         {e.index, %{id: e.id, lifetime: e.lifetime, components: e.components}}
       end) ++
         Enum.map(delta.moved, fn m ->
           {m.index, Map.fetch!(moved_map, {m.id, m.lifetime})}
         end))
      |> Enum.sort_by(&elem(&1, 0))

    after_inserts =
      Enum.reduce(inserts, kept, fn {idx, item}, acc ->
        List.insert_at(acc, idx, item)
      end)

    updates = Map.new(delta.updated, &{{&1.id, &1.lifetime}, &1.components})

    Enum.map(after_inserts, fn item ->
      case Map.fetch(updates, {item.id, item.lifetime}) do
        :error ->
          item

        {:ok, patch} ->
          comps =
            Enum.reduce(patch, item.components, fn
              {comp, nil}, m -> Map.delete(m, comp)
              {comp, val}, m -> Map.put(m, comp, val)
            end)

          %{item | components: comps}
      end
    end)
  end

  test "Restore and Fork transition active subscriptions to world_replaced; failed replacement leaves active" do
    {:ok, src} = OdgnEcs.open()
    {:ok, dst} = OdgnEcs.open()
    {:ok, dst2} = OdgnEcs.open()

    on_exit(fn ->
      OdgnEcs.close(src)
      OdgnEcs.close(dst)
      OdgnEcs.close(dst2)
    end)

    {:ok, src} = OdgnEcs.define(src, hp_comp())
    {:ok, e1} = OdgnEcs.create(src)
    :ok = OdgnEcs.put(src, e1, "hp", %{"v" => 42})
    {:ok, snap} = OdgnEcs.snapshot(src)

    {:ok, sub, []} = OdgnEcs.subscribe(dst, with: ["hp"], select: ["hp"])
    assert Subscription.status(sub) == :active

    # Failed restore (invalid writer_generation) leaves subscription active
    assert {:error, %OdgnEcs.Error{kind: :authority_required}} =
             OdgnEcs.restore(snap, dst, writer_generation: 0)

    assert Subscription.status(sub) == :active
    assert {:ok, %{left: [], entered: [], moved: [], updated: []}} = Subscription.pull(sub)

    # Successful restore transitions to resync_required(:world_replaced)
    assert {:ok, _restored, _meta} = OdgnEcs.restore(snap, dst, writer_generation: 1)
    assert Subscription.status(sub) == :resync_required
    assert {:resync_required, :world_replaced} = Subscription.pull(sub)

    assert {:ok, [%{id: ^e1, components: %{"hp" => %{"v" => 42}}}]} = Subscription.resync(sub)
    assert Subscription.status(sub) == :active

    # Fork transitions active subscription on dst2 to world_replaced
    {:ok, sub2, []} = OdgnEcs.subscribe(dst2, with: ["hp"], select: ["hp"])
    assert {:ok, _forked} = OdgnEcs.fork(snap, dst2)
    assert {:resync_required, :world_replaced} = Subscription.pull(sub2)
  end

  test "closing the World disposes active and resync_required subscriptions" do
    {:ok, world} = OdgnEcs.open()
    {:ok, world} = OdgnEcs.define(world, hp_comp())
    {:ok, a} = OdgnEcs.create(world)
    {:ok, b} = OdgnEcs.create(world)
    :ok = OdgnEcs.put(world, a, "hp", %{"v" => 1})
    :ok = OdgnEcs.put(world, b, "hp", %{"v" => 2})

    {:ok, s_active, _} = OdgnEcs.subscribe(world, with: ["hp"], select: ["hp"])

    {:ok, s_overflow, _} =
      OdgnEcs.subscribe(world, with: ["hp"], select: ["hp"], max_changes: 1)

    :ok = OdgnEcs.put(world, a, "hp", %{"v" => 10})
    :ok = OdgnEcs.put(world, b, "hp", %{"v" => 20})
    assert Subscription.status(s_overflow) == :resync_required

    :ok = OdgnEcs.close(world)
    assert Subscription.status(s_active) == :disposed
    assert :ets.info(s_active.table) == :undefined
    assert {:error, :disposed} = Subscription.pull(s_active)
    assert {:error, :disposed} = Subscription.resync(s_active)
    assert Subscription.status(s_overflow) == :disposed
    assert :ets.info(s_overflow.table) == :undefined
    assert {:error, :disposed} = Subscription.pull(s_overflow)
  end

  test "exiting subscriber process cleans up automatically without disturbing commits or siblings" do
    {:ok, world} = OdgnEcs.open()
    on_exit(fn -> OdgnEcs.close(world) end)
    {:ok, world} = OdgnEcs.define(world, hp_comp())
    {:ok, a} = OdgnEcs.create(world)
    :ok = OdgnEcs.put(world, a, "hp", %{"v" => 1})

    {:ok, sibling, _} = OdgnEcs.subscribe(world, with: ["hp"], select: ["hp"])

    parent = self()

    pid =
      spawn(fn ->
        {:ok, dead_sub, _} = OdgnEcs.subscribe(world, with: ["hp"], select: ["hp"])
        send(parent, {:sub, dead_sub})
      end)

    ref = Process.monitor(pid)
    assert_receive {:sub, dead_sub}
    assert_receive {:DOWN, ^ref, :process, ^pid, _}

    :ok = OdgnEcs.put(world, a, "hp", %{"v" => 99})
    assert {:error, :disposed} = Subscription.pull(dead_sub)

    assert {:ok, %{updated: [%{id: ^a, components: %{"hp" => %{"v" => 99}}}]}} =
             Subscription.pull(sibling)
  end

  test "exiting World opener makes live subscription return :unavailable" do
    parent = self()

    opener =
      spawn(fn ->
        {:ok, world} = OdgnEcs.open()
        {:ok, world} = OdgnEcs.define(world, hp_comp())
        send(parent, {:world, world})

        receive do
          :stop -> :ok
        end
      end)

    assert_receive {:world, world}
    {:ok, sub, []} = OdgnEcs.subscribe(world, with: ["hp"], select: ["hp"])

    ref = Process.monitor(opener)
    send(opener, :stop)
    assert_receive {:DOWN, ^ref, :process, ^opener, _}

    assert {:error, :unavailable} = Subscription.pull(sub)
    assert {:error, :unavailable} = Subscription.resync(sub)
    assert :ok = Subscription.dispose(sub)
    assert {:error, :disposed} = Subscription.pull(sub)
  end

  test "Mnesia checks busy before Writer authority before option validation" do
    {:ok, w1} = OdgnEcs.open(backend: Mnesia, writer_generation: 1)
    on_exit(fn -> OdgnEcs.close(w1) end)
    world_id = OdgnEcs.world_id(w1)
    {:ok, w1} = OdgnEcs.define(w1, hp_comp())
    {:ok, sub, []} = OdgnEcs.subscribe(w1, with: ["hp"], select: ["hp"])

    # Simulate failover advancing the persisted writer generation in Mnesia
    table = w1.state.table

    {:atomic, :ok} =
      :mnesia.transaction(fn ->
        [{^table, key, meta}] = :mnesia.wread({table, {world_id, :meta}})
        :mnesia.write({table, key, %{meta | writer_generation: 2}})
      end)

    # Stale authority fails before option validation
    assert {:error, %OdgnEcs.Error{kind: :stale_writer}} =
             OdgnEcs.subscribe(w1, max_changes: 0)

    assert {:error, %OdgnEcs.Error{kind: :stale_writer}} = Subscription.pull(sub)

    # Busy takes precedence over stale authority
    :ok = OdgnEcs.begin(w1)
    assert {:error, :busy} = OdgnEcs.subscribe(w1, max_changes: 0)
    assert {:error, :busy} = Subscription.pull(sub)
    :ok = OdgnEcs.rollback(w1)
  end

  test "unconfirmed commit transitions to unconfirmed_commit when transaction ends" do
    defmodule FlakyBackend do
      @behaviour OdgnEcs.Store
      alias OdgnEcs.Memory

      defdelegate open(target, opts), to: Memory
      defdelegate close(state), to: Memory
      defdelegate world_id(state), to: Memory
      defdelegate set_world_id(state, id), to: Memory
      defdelegate present_state(state), to: Memory
      defdelegate largest_entity_id(state), to: Memory
      defdelegate advance_entity_id_floor(state, min_id), to: Memory
      defdelegate in_transaction?(state), to: Memory
      defdelegate begin(state), to: Memory
      defdelegate rollback(state), to: Memory
      defdelegate savepoint(state, name), to: Memory
      defdelegate release(state, name), to: Memory
      defdelegate rollback_to(state, name), to: Memory
      defdelegate definitions(state), to: Memory
      defdelegate definition(state, name), to: Memory
      defdelegate define(state, prev, next, changes), to: Memory
      defdelegate insert_entity(state, eid), to: Memory
      defdelegate delete(state, eid), to: Memory
      defdelegate exists?(state, eid), to: Memory
      defdelegate entities(state), to: Memory
      defdelegate write(state, comp, rows), to: Memory
      defdelegate remove(state, comp, eid), to: Memory

      def select(state, query, selected) do
        if Process.get(:flaky_select_fail, false) do
          Process.put(:flaky_select_fail, false)
          raise "transient select error"
        end

        Memory.select(state, query, selected)
      end

      defdelegate take_changes(state), to: Memory
      defdelegate peek_changes(state), to: Memory
      defdelegate system_runs(state), to: Memory
      defdelegate record_system_run(state, name, at), to: Memory
      defdelegate host_collections(state), to: Memory
      defdelegate host_define_collection(state, name, type), to: Memory
      defdelegate host_get(state, name, key), to: Memory
      defdelegate host_put(state, name, key, val), to: Memory
      defdelegate host_delete(state, name, key), to: Memory
      defdelegate host_scan(state, name, opts), to: Memory
      defdelegate host_count(state, name), to: Memory
      defdelegate edl_ensure(state), to: Memory
      defdelegate edl_hash(state), to: Memory
      defdelegate edl_put_hash(state, hash), to: Memory
      defdelegate edl_atom_names(state), to: Memory
      defdelegate edl_atom_lineage(state, name), to: Memory
      defdelegate edl_entity_lineage(state, eid), to: Memory
      defdelegate edl_put_entity_lineage(state, eid, bases), to: Memory
      defdelegate edl_replace_atoms(state, atoms), to: Memory
      defdelegate edl_script_owners(state), to: Memory
      defdelegate edl_sync_entity_scripts(state, scripts), to: Memory
      defdelegate edl_deleted_names(state), to: Memory
      defdelegate edl_put_deleted_name(state, name, eid), to: Memory
      defdelegate edl_values(state, eid), to: Memory
      defdelegate edl_replace_values(state, eid, vals), to: Memory
      defdelegate engine_ensure(state), to: Memory
      defdelegate engine_world_time(state), to: Memory
      defdelegate engine_put_world_time(state, at), to: Memory
      defdelegate engine_list_timers(state, opts), to: Memory
      defdelegate engine_schedule_timer(state, timer), to: Memory
      defdelegate engine_restore_timer(state, timer), to: Memory
      defdelegate engine_delete_timer(state, id), to: Memory
      defdelegate engine_next_timer(state), to: Memory
      defdelegate engine_list_waiting(state), to: Memory
      defdelegate engine_insert_waiting(state, actor, input), to: Memory
      defdelegate engine_delete_waiting(state, id), to: Memory
      defdelegate engine_take_waiting(state), to: Memory
      defdelegate engine_list_receipts(state), to: Memory
      defdelegate engine_get_receipt(state, key), to: Memory
      defdelegate engine_put_receipt(state, receipt), to: Memory
      defdelegate engine_prune_receipts(state, opts), to: Memory

      def commit(state) do
        case Process.get(:flaky_commit_mode, :ok) do
          :keep ->
            Process.put(:flaky_commit_mode, :ok)
            {:error, OdgnEcs.Error.new(:other, "transient")}

          :drop ->
            Process.put(:flaky_commit_mode, :ok)
            :ok = Memory.commit(state)
            {:error, OdgnEcs.Error.new(:other, "lost ack")}

          :ok ->
            Memory.commit(state)
        end
      end
    end

    {:ok, world} = OdgnEcs.open(backend: FlakyBackend)
    on_exit(fn -> OdgnEcs.close(world) end)
    {:ok, world} = OdgnEcs.define(world, hp_comp())
    {:ok, e1} = OdgnEcs.create(world)
    :ok = OdgnEcs.put(world, e1, "hp", %{"v" => 10})

    {:ok, sub, _} = OdgnEcs.subscribe(world, with: ["hp"], select: ["hp"])

    # Keeps transaction open -> retry commits and publishes
    :ok = OdgnEcs.begin(world)
    :ok = OdgnEcs.put(world, e1, "hp", %{"v" => 20})
    Process.put(:flaky_commit_mode, :keep)
    assert {:error, _} = OdgnEcs.commit(world)
    assert Subscription.status(sub) == :active
    :ok = OdgnEcs.commit(world)

    assert {:ok, %{updated: [%{id: ^e1, components: %{"hp" => %{"v" => 20}}}]}} =
             Subscription.pull(sub)

    # Ends transaction without confirmation -> resync_required(:unconfirmed_commit)
    :ok = OdgnEcs.begin(world)
    :ok = OdgnEcs.put(world, e1, "hp", %{"v" => 30})
    Process.put(:flaky_commit_mode, :drop)
    assert {:error, _} = OdgnEcs.commit(world)
    assert {:resync_required, :unconfirmed_commit} = Subscription.pull(sub)
    assert {:ok, [%{id: ^e1, components: %{"hp" => %{"v" => 30}}}]} = Subscription.resync(sub)

    # Failed resync read must preserve baseline and queued updates
    :ok = OdgnEcs.put(world, e1, "hp", %{"v" => 40})
    Process.put(:flaky_select_fail, true)
    assert_raise RuntimeError, "transient select error", fn -> Subscription.resync(sub) end
    assert Subscription.status(sub) == :active

    assert {:ok, %{updated: [%{id: ^e1, components: %{"hp" => %{"v" => 40}}}]}} =
             Subscription.pull(sub)

    # Read failure during cascade deletion capture must not abort OdgnEcs.delete/2
    {:ok, world} =
      OdgnEcs.define(world, %Component{
        name: "owner",
        columns: [%Column{name: "v", type: :eid, on_delete: :cascade}]
      })

    {:ok, child} = OdgnEcs.create(world)
    :ok = OdgnEcs.put(world, child, "owner", %{"v" => e1})

    # Already resync_required handle skips deletion read and stays resync_required
    {:ok, sub_resync, _} = OdgnEcs.subscribe(world, with: ["hp"], select: ["hp"], max_changes: 1)
    {:ok, other} = OdgnEcs.create(world)
    :ok = OdgnEcs.put(world, other, "hp", %{"v" => 1})
    :ok = OdgnEcs.put(world, e1, "hp", %{"v" => 41})
    assert Subscription.status(sub_resync) == :resync_required

    Process.put(:flaky_select_fail, true)
    assert :ok = OdgnEcs.delete(world, e1)
    refute OdgnEcs.exists?(world, e1)
    refute OdgnEcs.exists?(world, child)
    assert Subscription.status(sub) == :failed
    assert Subscription.status(sub_resync) == :resync_required
  end

  for backend_opts <- [[], [backend: Mnesia]] do
    test "randomized stress test matches fresh query (#{inspect(backend_opts)})" do
      {:ok, world} = OdgnEcs.open(unquote(backend_opts))
      on_exit(fn -> OdgnEcs.close(world) end)

      {:ok, world} = OdgnEcs.define(world, score_comp())
      {:ok, world} = OdgnEcs.define(world, pos_comp())
      {:ok, world} = OdgnEcs.define(world, tag_comp())

      :rand.seed(:exsss, {101, 202, 303})

      live_ids =
        for _ <- 1..25 do
          {:ok, id} = OdgnEcs.create(world)

          if :rand.uniform() < 0.7,
            do: :ok = OdgnEcs.put(world, id, "score", %{"v" => :rand.uniform(7)})

          if :rand.uniform() < 0.8,
            do: :ok = OdgnEcs.put(world, id, "pos", %{"x" => :rand.uniform(100)})

          if :rand.uniform() < 0.5,
            do: :ok = OdgnEcs.put(world, id, "tag", %{"v" => "t#{:rand.uniform(4)}"})

          id
        end

      OdgnEcs.take_changes(world)

      configs = [
        [with: ["pos"], order_by: [{"score", "v", :asc}], select: ["score", "pos", "tag"]],
        [
          with: ["pos"],
          order_by: [{"score", "v", :desc}, {"pos", "x", :asc}],
          offset: 3,
          limit: 6,
          select: ["score", "pos"]
        ],
        [
          where: [{"pos", "x", :>=, 25}],
          order_by: [{"score", "v", :asc}],
          offset: 0,
          limit: 5,
          select: ["score", "tag"]
        ]
      ]

      subs =
        Enum.map(configs, fn cfg ->
          {:ok, sub, items} = OdgnEcs.subscribe(world, cfg)
          %{cfg: cfg, sub: sub, client: items}
        end)

      fresh_of = fn cfg ->
        q_opts = Keyword.take(cfg, [:with, :where, :order_by])
        select_names = Keyword.get(cfg, :select, [])
        offset = Keyword.get(cfg, :offset, 0)
        limit = Keyword.get(cfg, :limit, nil)
        rows = OdgnEcs.select(world, select_names, q_opts)

        sliced =
          if limit == nil,
            do: Enum.drop(rows, offset),
            else: rows |> Enum.drop(offset) |> Enum.take(limit)

        Enum.map(sliced, fn {id, comps} ->
          {:ok, gen} = OdgnEcs.entity_generation(world, id)
          ident = Inspect.identity(world, id, gen)
          %{id: ident.id, lifetime: ident.lifetime, components: comps}
        end)
      end

      Enum.reduce(0..149, {live_ids, subs}, fn step, {ids_acc, subs_acc} ->
        use_tx = :rand.uniform() < 0.4
        do_rollback = use_tx and :rand.uniform() < 0.25
        if use_tx, do: :ok = OdgnEcs.begin(world)

        ids_acc =
          Enum.reduce(1..(1 + :rand.uniform(3)), ids_acc, fn _, cur_ids ->
            r = :rand.uniform()

            cond do
              r < 0.15 and length(cur_ids) < 50 ->
                {:ok, id} = OdgnEcs.create(world)

                if :rand.uniform() < 0.8,
                  do: :ok = OdgnEcs.put(world, id, "pos", %{"x" => :rand.uniform(100)})

                if :rand.uniform() < 0.7,
                  do: :ok = OdgnEcs.put(world, id, "score", %{"v" => :rand.uniform(7)})

                if do_rollback, do: cur_ids, else: cur_ids ++ [id]

              r < 0.25 and length(cur_ids) > 5 ->
                id = Enum.at(cur_ids, :rand.uniform(length(cur_ids)) - 1)
                :ok = OdgnEcs.delete(world, id)

                if :rand.uniform() < 0.4 do
                  :ok = OdgnEcs.restore_entity(world, id)
                  :ok = OdgnEcs.put(world, id, "pos", %{"x" => :rand.uniform(100)})
                  :ok = OdgnEcs.put(world, id, "score", %{"v" => :rand.uniform(7)})
                  cur_ids
                else
                  if do_rollback, do: cur_ids, else: List.delete(cur_ids, id)
                end

              cur_ids != [] ->
                id = Enum.at(cur_ids, :rand.uniform(length(cur_ids)) - 1)
                cr = :rand.uniform()

                cond do
                  cr < 0.4 ->
                    val = if :rand.uniform() < 0.15, do: nil, else: :rand.uniform(7)
                    :ok = OdgnEcs.put(world, id, "score", %{"v" => val})

                  cr < 0.7 ->
                    :ok = OdgnEcs.put(world, id, "pos", %{"x" => :rand.uniform(100)})

                  cr < 0.85 ->
                    if :rand.uniform() < 0.5,
                      do: :ok = OdgnEcs.put(world, id, "tag", %{"v" => "t#{:rand.uniform(4)}"}),
                      else: :ok = OdgnEcs.remove(world, id, "tag")

                  true ->
                    :ok = OdgnEcs.remove(world, id, "pos")
                end

                cur_ids

              true ->
                cur_ids
            end
          end)

        if use_tx do
          if do_rollback do
            :ok = OdgnEcs.rollback(world)
          else
            :ok = OdgnEcs.commit(world)
          end
        end

        subs_acc =
          subs_acc
          |> Enum.with_index()
          |> Enum.map(fn {entry, idx} ->
            if rem(step, idx + 1) == 0 or step == 149 do
              {:ok, delta} = Subscription.pull(entry.sub)
              next_client = apply_delta(entry.client, delta)
              assert next_client == fresh_of.(entry.cfg)
              %{entry | client: next_client}
            else
              entry
            end
          end)

        {ids_acc, subs_acc}
      end)
    end
  end
end
