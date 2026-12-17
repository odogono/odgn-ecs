defmodule OdgnEcs.MnesiaReplicatedFailoverTest do
  use ExUnit.Case, async: false
  @moduletag :distributed
  @compile {:no_warn_undefined, :mnesia}

  alias OdgnEcs.{Error, Format, Router}
  alias OdgnEcs.TestSupport.PeerCluster

  @peer_helper_source ~S"""
  defmodule OdgnEcs.TestReplicatedWriter do
    use GenServer
    @compile {:no_warn_undefined, :mnesia}

    alias OdgnEcs.{Column, Component, Mnesia}

    @wallet %Component{
      name: "wallet",
      columns: [%Column{name: "gold", type: :int, default: 0}]
    }

    def start_inconsistent_watcher do
      parent = self()

      pid =
        spawn(fn ->
          {:ok, _} = :mnesia.subscribe(:system)
          send(parent, {:subscribed, self()})
          inconsistent_watcher_loop(nil, nil)
        end)

      receive do
        {:subscribed, ^pid} -> pid
      after
        5_000 -> raise "Timed out subscribing to Mnesia system events"
      end
    end

    def await_inconsistent_database(watcher_pid, timeout \\ 5_000) do
      ref = make_ref()
      send(watcher_pid, {:await, self(), ref})

      receive do
        {^ref, result} -> result
      after
        timeout -> {:error, :timeout}
      end
    end

    defp inconsistent_watcher_loop(event, waiter) do
      case {event, waiter} do
        {{:ok, _, _} = ev, {pid, ref}} ->
          send(pid, {ref, ev})
          :ok

        _ ->
          receive do
            {:mnesia_system_event, {:inconsistent_database, context, other_node}} ->
              inconsistent_watcher_loop({:ok, context, other_node}, waiter)

            {:await, pid, ref} ->
              inconsistent_watcher_loop(event, {pid, ref})

            _ ->
              inconsistent_watcher_loop(event, waiter)
          after
            10_000 ->
              :ok
          end
      end
    end

    def start_link(opts) do
      name = Keyword.fetch!(opts, :name)
      GenServer.start_link(__MODULE__, opts, name: name)
    end

    @impl true
    def init(opts) do
      table = Keyword.fetch!(opts, :table)
      world_id = Keyword.get(opts, :world_id)
      min_generation = Keyword.get(opts, :min_generation)

      open_opts =
        [backend: Mnesia, table: table]
        |> then(fn o -> if world_id, do: Keyword.put(o, :world_id, world_id), else: o end)
        |> then(fn o ->
          if min_generation, do: Keyword.put(o, :min_generation, min_generation), else: o
        end)

      with {:ok, world} <- OdgnEcs.open(open_opts),
           {:ok, world} <- OdgnEcs.define(world, @wallet),
           :ok <- OdgnEcs.define_collection(world, "kv", :string) do
        payout_timer = fn step, %{"owner" => owner} = timer ->
          :ok = OdgnEcsEngine.Timers.remove(step.world, timer)
          gold = OdgnEcs.get(step.world, owner, "wallet")["gold"]
          :ok = OdgnEcs.put(step.world, owner, "wallet", %{"gold" => gold + 50})
        end

        engine = OdgnEcsEngine.new(world, timers: %{"payout" => payout_timer})
        {:ok, %{world: world, engine: engine, table: table, step_runs: 0}}
      else
        {:error, reason} -> {:stop, reason}
      end
    end

    def restore_in_process(table, snapshot, stale_gens, fresh_gen) do
      {:ok, dest} = OdgnEcs.open(backend: Mnesia, table: table)

      try do
        stale_results =
          Enum.map(stale_gens, fn gen ->
            OdgnEcs.restore(snapshot, dest, writer_generation: gen)
          end)

        case OdgnEcs.restore(snapshot, dest, writer_generation: fresh_gen) do
          {:ok, restored, meta} ->
            :ok = OdgnEcs.close(restored)
            {:ok, stale_results, meta}

          {:error, _} = err ->
            _ = OdgnEcs.close(dest)
            {:error, stale_results, err}
        end
      rescue
        e ->
          _ = OdgnEcs.close(dest)
          reraise e, __STACKTRACE__
      end
    end

    @impl true
    def terminate(_reason, %{world: world}) do
      _ = OdgnEcs.close(world)
      :ok
    end

    @impl true
    def handle_call(:info, _from, %{world: w, engine: e} = state) do
      reply = %{
        node: node(),
        world_id: OdgnEcs.world_id(w),
        writer_generation: Mnesia.writer_generation(w),
        entities: OdgnEcs.entities(w),
        world_time: OdgnEcsEngine.world_time(e),
        stopped?: OdgnEcsEngine.stopped?(e),
        step_runs: state.step_runs
      }

      {:reply, {:ok, reply}, state}
    end

    def handle_call({:authoritative_get_wallet, eid, check_opts}, _from, %{world: w} = state) do
      case Mnesia.check_authority(w, check_opts) do
        :ok -> {:reply, {:ok, OdgnEcs.get(w, eid, "wallet")}, state}
        {:error, _} = err -> {:reply, err, state}
      end
    end

    def handle_call({:get_wallet_local, eid}, _from, %{world: w} = state) do
      {:reply, {:ok, OdgnEcs.get(w, eid, "wallet")}, state}
    end

    def handle_call({:host_get, key}, _from, %{world: w} = state) do
      case Mnesia.check_authority(w) do
        :ok -> {:reply, OdgnEcs.host_get(w, "kv", key), state}
        {:error, _} = err -> {:reply, err, state}
      end
    end

    def handle_call(:take_waiting, _from, %{world: w} = state) do
      {:reply, {:ok, OdgnEcsEngine.Tables.take_waiting(w)}, state}
    end

    def handle_call(:list_timers, _from, %{world: w} = state) do
      {:reply, {:ok, OdgnEcsEngine.Timers.all(w)}, state}
    end

    def handle_call(:next_timer_at, _from, %{world: w} = state) do
      {:reply, {:ok, OdgnEcsEngine.Timers.next_at(w)}, state}
    end

    def handle_call({:advance, ms}, _from, state) do
      next_engine = OdgnEcsEngine.advance(state.engine, ms)
      {:reply, {:ok, OdgnEcsEngine.world_time(next_engine)}, %{state | engine: next_engine}}
    end

    def handle_call({:get_receipt, key}, _from, %{world: w} = state) do
      {:reply, OdgnEcsEngine.get_receipt(w, key), state}
    end

    def handle_call(:snapshot, _from, %{world: w} = state) do
      {:reply, OdgnEcs.snapshot(w), state}
    end

    def handle_call({:fund_step_and_drop_ack, eid, gold, kv_val, opts}, _from, state) do
      {schedule_timer, opts} = Keyword.pop(opts, :schedule_timer)
      {insert_waiting, opts} = Keyword.pop(opts, :insert_waiting)

      {{:ok, _out}, _next_engine} =
        OdgnEcsEngine.step(
          state.engine,
          fn step ->
            target_eid =
              if eid == :new do
                {:ok, created} = OdgnEcs.create(step.world)
                created
              else
                eid
              end

            :ok = OdgnEcs.put(step.world, target_eid, "wallet", %{"gold" => gold})
            if kv_val != nil, do: :ok = OdgnEcs.host_put(step.world, "kv", "order", kv_val)

            if schedule_timer do
              {timer_name, fire_at_ms} = schedule_timer

              :ok =
                OdgnEcsEngine.Timers.schedule(step.world, %{
                  owner: target_eid,
                  script: "payout",
                  name: timer_name,
                  at: fire_at_ms * 1_000,
                  message: "payout",
                  args: "[]"
                })
            end

            if insert_waiting do
              _wid =
                OdgnEcsEngine.Tables.insert_waiting(step.world, target_eid, insert_waiting)
            end

            {node(), target_eid}
          end,
          opts
        )

      # Commit has already landed across the majority; halt the node immediately
      # before replying so the caller genuinely loses the acknowledgement.
      :erlang.halt(0)
    end

    def handle_call({:fund_step, eid, gold, kv_val, opts}, _from, state) do
      ran = :atomics.new(1, [])
      {schedule_timer, opts} = Keyword.pop(opts, :schedule_timer)
      {insert_waiting, opts} = Keyword.pop(opts, :insert_waiting)

      result =
        try do
          OdgnEcsEngine.step(
            state.engine,
            fn step ->
              :atomics.add(ran, 1, 1)

              target_eid =
                if eid == :new do
                  {:ok, created} = OdgnEcs.create(step.world)
                  created
                else
                  eid
                end

              :ok = OdgnEcs.put(step.world, target_eid, "wallet", %{"gold" => gold})
              if kv_val != nil, do: :ok = OdgnEcs.host_put(step.world, "kv", "order", kv_val)

              if schedule_timer do
                {timer_name, fire_at_ms} = schedule_timer

                :ok =
                  OdgnEcsEngine.Timers.schedule(step.world, %{
                    owner: target_eid,
                    script: "payout",
                    name: timer_name,
                    at: fire_at_ms * 1_000,
                    message: "payout",
                    args: "[]"
                  })
              end

              if insert_waiting do
                _wid =
                  OdgnEcsEngine.Tables.insert_waiting(step.world, target_eid, insert_waiting)
              end

              {node(), target_eid}
            end,
            opts
          )
        catch
          :exit, {:commit_failed, reason} -> {:commit_failed, reason}
        end

      case result do
        {{:ok, out}, next_engine} ->
          next_runs = state.step_runs + :atomics.get(ran, 1)
          {:reply, {:ok, out}, %{state | engine: next_engine, step_runs: next_runs}}

        {:commit_failed, reason} ->
          {:reply, {:error, reason}, state}
      end
    end

    def handle_call(:stop_writer, _from, state) do
      {:stop, :normal, :ok, state}
    end
  end
  """

  [{helper_mod, helper_bin}] =
    Code.compile_string(@peer_helper_source, "test_replicated_writer.ex")

  @helper_mod helper_mod
  @helper_bin helper_bin

  defp ensure_epmd!, do: PeerCluster.ensure_epmd!()
  defp random_token, do: PeerCluster.random_token()
  defp random_cookie, do: PeerCluster.random_cookie()
  defp make_unique_dir!(prefix), do: PeerCluster.make_unique_dir!(prefix)

  defp start_peer!(name_atom, cookie_charlist) do
    PeerCluster.start_peer!(
      name_atom,
      cookie_charlist,
      {@helper_mod, ~c"test_replicated_writer.beam", @helper_bin}
    )
  end

  defp stop_peer_safe(peer), do: PeerCluster.stop_peer_safe(peer)

  defp wait_for_node_down!(observer_peer, target_node, attempts \\ 200),
    do: PeerCluster.wait_for_node_down!(observer_peer, target_node, attempts)

  defp wait_for_active_replicas!(peer, table, expected_sorted, attempts \\ 200)

  defp wait_for_active_replicas!(peer, table, expected_sorted, 0) do
    actual = :peer.call(peer, :mnesia, :table_info, [table, :active_replicas]) |> Enum.sort()

    flunk(
      "Timed out waiting for active_replicas on #{inspect(table)} to be #{inspect(expected_sorted)}, got #{inspect(actual)}"
    )
  end

  defp wait_for_active_replicas!(peer, table, expected_sorted, attempts) do
    actual = :peer.call(peer, :mnesia, :table_info, [table, :active_replicas]) |> Enum.sort()

    if actual == expected_sorted do
      :ok
    else
      Process.sleep(10)
      wait_for_active_replicas!(peer, table, expected_sorted, attempts - 1)
    end
  end

  defp setup_three_node_cluster!(prefix, table) do
    ensure_epmd!()
    tok = random_token()
    cookie = random_cookie()
    dir_a = make_unique_dir!("#{prefix}_a")
    dir_b = make_unique_dir!("#{prefix}_b")
    dir_c = make_unique_dir!("#{prefix}_c")

    {peer_gw, node_gw} = start_peer!(String.to_atom("#{prefix}_gw_#{tok}"), cookie)
    {peer_a, node_a} = start_peer!(String.to_atom("#{prefix}_a_#{tok}"), cookie)
    {peer_b, node_b} = start_peer!(String.to_atom("#{prefix}_b_#{tok}"), cookie)
    {peer_c, node_c} = start_peer!(String.to_atom("#{prefix}_c_#{tok}"), cookie)

    {:ok, peers_agent} =
      Agent.start(fn -> %{gw: peer_gw, a: peer_a, b: peer_b, c: peer_c} end)

    on_exit(fn ->
      peers = Agent.get(peers_agent, &Map.values/1)
      Agent.stop(peers_agent)
      for p <- peers, do: stop_peer_safe(p)
      File.rm_rf!(dir_a)
      File.rm_rf!(dir_b)
      File.rm_rf!(dir_c)
    end)

    # Fully mesh the 3 Mnesia nodes and connect gateway to all 3
    for {p, n} <- [
          {peer_a, node_b},
          {peer_a, node_c},
          {peer_b, node_c},
          {peer_gw, node_a},
          {peer_gw, node_b},
          {peer_gw, node_c}
        ] do
      assert true == :peer.call(p, Node, :connect, [n])
    end

    # Configure shared 3-node Mnesia schema
    :ok = :peer.call(peer_a, Application, :put_env, [:mnesia, :dir, String.to_charlist(dir_a)])
    :ok = :peer.call(peer_b, Application, :put_env, [:mnesia, :dir, String.to_charlist(dir_b)])
    :ok = :peer.call(peer_c, Application, :put_env, [:mnesia, :dir, String.to_charlist(dir_c)])

    assert :ok = :peer.call(peer_a, :mnesia, :create_schema, [[node_a, node_b, node_c]])
    assert :ok = :peer.call(peer_a, :mnesia, :start, [])
    assert :ok = :peer.call(peer_b, :mnesia, :start, [])
    assert :ok = :peer.call(peer_c, :mnesia, :start, [])

    if table != nil do
      assert :ok =
               :peer.call(peer_a, OdgnEcs.Mnesia, :ensure_tables, [
                 [table: table, replicas: [node_a, node_b, node_c]]
               ])

      assert :ok = :peer.call(peer_b, :mnesia, :wait_for_tables, [[table], 5_000])
      assert :ok = :peer.call(peer_c, :mnesia, :wait_for_tables, [[table], 5_000])
    end

    %{
      cookie: cookie,
      peers_agent: peers_agent,
      gw: {peer_gw, node_gw},
      a: {peer_a, node_a, dir_a},
      b: {peer_b, node_b, dir_b},
      c: {peer_c, node_c, dir_c}
    }
  end

  defp partition_node_a!(%{a: {pa, na, _}, b: {pb, nb, _}, c: {pc, nc, _}}) do
    part_cookie = :"partitioned_#{random_token()}"
    :peer.call(pa, :erlang, :set_cookie, [nb, part_cookie])
    :peer.call(pa, :erlang, :set_cookie, [nc, part_cookie])
    :peer.call(pb, :erlang, :set_cookie, [na, part_cookie])
    :peer.call(pc, :erlang, :set_cookie, [na, part_cookie])
    :peer.call(pa, Node, :disconnect, [nb])
    :peer.call(pa, Node, :disconnect, [nc])
    wait_for_node_down!(pb, na)
    wait_for_node_down!(pc, na)
    wait_for_node_down!(pa, nb)
    wait_for_node_down!(pa, nc)
  end

  defp reconnect_node_a!(%{cookie: cookie, a: {pa, na, _}, b: {pb, nb, _}, c: {pc, nc, _}}) do
    shared = List.to_atom(cookie)
    :peer.call(pa, :erlang, :set_cookie, [nb, shared])
    :peer.call(pa, :erlang, :set_cookie, [nc, shared])
    :peer.call(pb, :erlang, :set_cookie, [na, shared])
    :peer.call(pc, :erlang, :set_cookie, [na, shared])
    assert true == :peer.call(pa, Node, :connect, [nb])
    assert true == :peer.call(pa, Node, :connect, [nc])
  end

  # -- Replicated table majority enforcement ----------------------------------

  test "enforces majority: true on multi-replica tables and reports quorum_status" do
    %{a: {pa, na, _}, b: {pb, nb, _}, c: {pc, nc, _}} = setup_three_node_cluster!("repval", nil)
    replicas = Enum.sort([na, nb, nc])

    # Refuses creating a multi-replica table with majority: false
    assert {:error, %Error{kind: :invalid_value}} =
             :peer.call(pa, OdgnEcs.Mnesia, :ensure_tables, [
               [table: :bad_maj, replicas: replicas, majority: false]
             ])

    # Even if Host creates a multi-replica table directly with majority: false, open refuses it
    assert {:atomic, :ok} =
             :peer.call(pa, :mnesia, :create_table, [
               :raw_no_maj,
               [disc_copies: replicas, type: :set, attributes: [:key, :value], majority: false]
             ])

    assert :ok = :peer.call(pb, :mnesia, :wait_for_tables, [[:raw_no_maj], 5_000])

    assert {:error, %Error{kind: :mnesia, message: msg}} =
             :peer.call(pb, OdgnEcs, :open, [[backend: OdgnEcs.Mnesia, table: :raw_no_maj]])

    assert msg =~ "majority: true"

    # Creating via ensure_tables enables majority: true automatically
    assert :ok =
             :peer.call(pa, OdgnEcs.Mnesia, :ensure_tables, [
               [table: :good_rep, replicas: replicas]
             ])

    assert :ok = :peer.call(pb, :mnesia, :wait_for_tables, [[:good_rep], 5_000])
    assert :ok = :peer.call(pc, :mnesia, :wait_for_tables, [[:good_rep], 5_000])

    assert {:ok,
            %{
              table: :good_rep,
              local_copy?: true,
              majority_enabled?: true,
              replicas: ^replicas,
              active_replicas: ^replicas,
              quorum_size: 2,
              has_majority?: true
            }} = :peer.call(pb, OdgnEcs.Mnesia, :quorum_status, [:good_rep])

    # delete_world/2 refuses replicated tables so a remote node cannot erase :meta
    # and allow two Writers to reuse generation 1 concurrently.
    world_id = Format.generate_world_id()

    {:ok, _} =
      :peer.call(pa, @helper_mod, :start_link, [
        [name: :writer_del_a, table: :good_rep, world_id: world_id]
      ])

    assert {:error, %Error{kind: :mnesia, message: del_msg}} =
             :peer.call(pb, OdgnEcs.Mnesia, :delete_world, [world_id, [table: :good_rep]])

    assert del_msg =~ "retire_world"

    # Writer A remains intact and able to commit
    assert {:ok, %{result: {^na, 1}}} =
             :peer.call(pa, GenServer, :call, [
               :writer_del_a,
               {:fund_step, :new, 55, "still-safe", [at: 100, idempotency_key: "del-guard"]}
             ])
  end

  # -- Explicit failover after Writer loss / lost acknowledgement -------------

  test "explicit promotion onto a Replica preserves Host data, timers, Waiting input abandonment, and retry receipts after lost ack" do
    table = :rep_failover

    %{peers_agent: peers_agent, gw: {pgw, _}, a: {pa, na, _}, b: {pb, nb, _}} =
      setup_three_node_cluster!("failover", table)

    world_id = Format.generate_world_id()

    {:ok, _} =
      :peer.call(pa, @helper_mod, :start_link, [
        [name: :writer_a, table: table, world_id: world_id]
      ])

    router = Router.new(placements: %{world_id => {:writer_a, na}})

    # Writer A commits a Step carrying Host data, a durable timer, a Waiting input,
    # and a Step receipt, then halts node_a BEFORE replying so the gateway
    # genuinely loses the acknowledgement (:writer_unreachable).
    assert {:error, %Error{kind: :writer_unreachable}} =
             :peer.call(pgw, Router, :call, [
               router,
               world_id,
               {:fund_step_and_drop_ack, :new, 100, "order-paid-1",
                [
                  at: 100,
                  idempotency_key: "charge-1",
                  receipt_result: "charged-100",
                  schedule_timer: {"bonus", 500},
                  insert_waiting: %{"ask" => "confirm"}
                ]}
             ])

    Agent.update(peers_agent, &Map.delete(&1, :a))
    wait_for_node_down!(pgw, na)
    wait_for_node_down!(pb, na)

    assert {:error, %Error{kind: :writer_unreachable}} =
             :peer.call(pgw, Router, :call, [router, world_id, :info])

    # Attempting promotion with stale min_generation: 1 fails with :authority_required
    assert {:error, %Error{kind: :authority_required}} =
             :peer.call(pb, OdgnEcs, :open, [
               [backend: OdgnEcs.Mnesia, table: table, world_id: world_id, min_generation: 1]
             ])

    # Host explicitly promotes Writer B on the surviving majority [nb, nc]
    {:ok, _} =
      :peer.call(pb, @helper_mod, :start_link, [
        [name: :writer_b, table: table, world_id: world_id, min_generation: 2]
      ])

    {:ok, router} = Router.place(router, world_id, {:writer_b, nb}, replace: true)

    assert {:ok,
            %{
              node: ^nb,
              world_id: ^world_id,
              writer_generation: 2,
              entities: [1],
              world_time: 100,
              step_runs: 0
            }} = :peer.call(pgw, Router, :call, [router, world_id, :info])

    # Authoritative reads on promoted Writer B preserve components and Host data
    assert {:ok, %{"gold" => 100}} =
             :peer.call(pgw, Router, :call, [router, world_id, {:authoritative_get_wallet, 1, []}])

    assert {:ok, "order-paid-1"} =
             :peer.call(pgw, Router, :call, [router, world_id, {:host_get, "order"}])

    # Waiting input is reported abandoned once on restart
    assert {:ok, [%{actor: 1, input: %{"ask" => "confirm"}}]} =
             :peer.call(pgw, Router, :call, [router, world_id, :take_waiting])

    assert {:ok, []} = :peer.call(pgw, Router, :call, [router, world_id, :take_waiting])

    # Durable timer survived and fires on schedule on the promoted Writer
    assert {:ok, 500_000} = :peer.call(pgw, Router, :call, [router, world_id, :next_timer_at])

    assert {:ok, [%{"owner" => 1, "script" => "payout", "name" => "bonus", "at" => 500_000}]} =
             :peer.call(pgw, Router, :call, [router, world_id, :list_timers])

    # Retrying the lost-ack Step with the same Idempotency key deduplicates without running Step code
    assert {:ok, %{deduplicated: true, receipt: %{result: "charged-100", world_time: 100}}} =
             :peer.call(pgw, Router, :call, [
               router,
               world_id,
               {:fund_step, 1, 999, "must-not-write",
                [at: 200, idempotency_key: "charge-1", receipt_result: "other"]}
             ])

    assert {:ok, %{step_runs: 0}} = :peer.call(pgw, Router, :call, [router, world_id, :info])

    assert {:ok, %{"gold" => 100}} =
             :peer.call(pgw, Router, :call, [router, world_id, {:authoritative_get_wallet, 1, []}])

    # Advancing World time to 500ms fires the surviving durable timer (+50 gold)
    assert {:ok, 500} = :peer.call(pgw, Router, :call, [router, world_id, {:advance, 500}])
    assert {:ok, nil} = :peer.call(pgw, Router, :call, [router, world_id, :next_timer_at])

    assert {:ok, %{"gold" => 150}} =
             :peer.call(pgw, Router, :call, [router, world_id, {:authoritative_get_wallet, 1, []}])
  end

  # -- Three-node partition, loss of majority, promotion, reconnect & recovery -

  test "three-node partition stops isolated Writer reads/writes, promotes on majority, fences reconnected former Writer, and recovers cleanly" do
    table = :rep_partition

    cluster = setup_three_node_cluster!("part", table)
    %{gw: {pgw, _}, a: {pa, na, _}, b: {pb, nb, _}, c: {pc, nc, _}} = cluster
    all_replicas = Enum.sort([na, nb, nc])
    majority_replicas = Enum.sort([nb, nc])

    world_id = Format.generate_world_id()

    {:ok, _} =
      :peer.call(pa, @helper_mod, :start_link, [
        [name: :writer_a, table: table, world_id: world_id]
      ])

    router = Router.new(placements: %{world_id => {:writer_a, na}})

    assert {:ok, %{result: {^na, 1}}} =
             :peer.call(pgw, Router, :call, [
               router,
               world_id,
               {:fund_step, :new, 50, "v1", [at: 100, idempotency_key: "s1"]}
             ])

    # Partition [na] | [nb, nc] while keeping node_a alive
    partition_node_a!(cluster)
    wait_for_active_replicas!(pa, table, [na])
    wait_for_active_replicas!(pb, table, majority_replicas)

    # Isolated node_a lost majority: quorum_status, authoritative reads, writes, and new opens all fail with :no_majority
    assert {:ok, %{has_majority?: false, active_replicas: [^na], quorum_size: 2}} =
             :peer.call(pa, OdgnEcs.Mnesia, :quorum_status, [table])

    assert {:error, %Error{kind: :no_majority}} =
             :peer.call(pgw, Router, :call, [router, world_id, {:authoritative_get_wallet, 1, []}])

    assert {:error, %Error{kind: :no_majority}} =
             :peer.call(pgw, Router, :call, [
               router,
               world_id,
               {:fund_step, 1, 999, "split-brain", [at: 150, idempotency_key: "bad-a"]}
             ])

    assert {:ok, %{stopped?: true}} = :peer.call(pgw, Router, :call, [router, world_id, :info])

    assert {:ok, %{"gold" => 50}} =
             :peer.call(pgw, Router, :call, [router, world_id, {:get_wallet_local, 1}])

    assert {:error, %Error{kind: :no_majority}} =
             :peer.call(pa, OdgnEcs, :open, [
               [backend: OdgnEcs.Mnesia, table: table]
             ])

    # Majority side [nb, nc] retains quorum and explicitly promotes Writer B (generation 2)
    assert {:ok, %{has_majority?: true, active_replicas: ^majority_replicas}} =
             :peer.call(pb, OdgnEcs.Mnesia, :quorum_status, [table])

    {:ok, _} =
      :peer.call(pb, @helper_mod, :start_link, [
        [name: :writer_b, table: table, world_id: world_id]
      ])

    {:ok, router_b} = Router.place(router, world_id, {:writer_b, nb}, replace: true)

    assert {:ok, %{writer_generation: 2}} =
             :peer.call(pgw, Router, :call, [router_b, world_id, :info])

    assert {:ok, %{result: {^nb, 1}}} =
             :peer.call(pgw, Router, :call, [
               router_b,
               world_id,
               {:fund_step, 1, 150, "v2", [at: 200, idempotency_key: "s2"]}
             ])

    assert {:ok, %{"gold" => 150}} =
             :peer.call(pgw, Router, :call, [
               router_b,
               world_id,
               {:authoritative_get_wallet, 1, []}
             ])

    # Heal network partition (reconnect node_a to node_b and node_c) without resync yet:
    # wait on Mnesia's real :inconsistent_database system event on node_a to prove
    # Mnesia observed the reconnect, then assert former Writer A STILL cannot serve or write.
    watcher = :peer.call(pa, @helper_mod, :start_inconsistent_watcher, [])
    reconnect_node_a!(cluster)

    assert {:ok, :running_partitioned_network, _} =
             :peer.call(pa, @helper_mod, :await_inconsistent_database, [watcher, 5_000])

    assert {:error, %Error{kind: :no_majority}} =
             :peer.call(pgw, Router, :call, [router, world_id, {:authoritative_get_wallet, 1, []}])

    assert {:error, %Error{kind: :no_majority}} =
             :peer.call(pa, OdgnEcs, :open, [[backend: OdgnEcs.Mnesia, table: table]])

    # Writer B keeps committing unaffected
    assert {:ok, %{result: {^nb, 1}}} =
             :peer.call(pgw, Router, :call, [
               router_b,
               world_id,
               {:fund_step, 1, 250, "v3", [at: 300, idempotency_key: "s3"]}
             ])

    # prepare_resync refuses while old Writer A is still open on node_a
    assert {:error, %Error{kind: :mnesia}} =
             :peer.call(pa, OdgnEcs.Mnesia, :prepare_resync, [table, [nb, nc]])

    # Close former Writer A, prepare_resync, verify complete_resync before restart keeps master_nodes,
    # then Host restarts Mnesia on node_a and calls complete_resync.
    assert :ok = :peer.call(pgw, Router, :call, [router, world_id, :stop_writer])

    assert :ok = :peer.call(pa, OdgnEcs.Mnesia, :prepare_resync, [table, [nb, nc]])

    assert {:error, %Error{kind: :no_majority}} =
             :peer.call(pa, OdgnEcs.Mnesia, :complete_resync, [table])

    assert [^nb, ^nc] = :peer.call(pa, :mnesia, :table_info, [table, :master_nodes])

    assert :stopped = :peer.call(pa, :mnesia, :stop, [])
    assert :ok = :peer.call(pa, :mnesia, :start, [])

    assert {:ok, %{has_majority?: true, active_replicas: ^all_replicas}} =
             :peer.call(pa, OdgnEcs.Mnesia, :complete_resync, [table])

    assert [] = :peer.call(pa, :mnesia, :table_info, [table, :master_nodes])
    wait_for_active_replicas!(pb, table, all_replicas)

    # Competing Writers in the healed cluster: promoting Writer C on node_c (gen 3)
    # immediately fences Writer B (gen 2) with :stale_writer so both cannot commit.
    {:ok, _} =
      :peer.call(pc, @helper_mod, :start_link, [
        [name: :writer_c, table: table, world_id: world_id]
      ])

    {:ok, router_c} = Router.place(router_b, world_id, {:writer_c, nc}, replace: true)

    assert {:ok, %{writer_generation: 3}} =
             :peer.call(pgw, Router, :call, [router_c, world_id, :info])

    # Default check_authority/1 (no options) immediately catches the superseded Writer B
    assert {:error, %Error{kind: :stale_writer}} =
             :peer.call(pgw, Router, :call, [
               router_b,
               world_id,
               {:authoritative_get_wallet, 1, []}
             ])

    assert {:error, %Error{kind: :stale_writer}} =
             :peer.call(pgw, Router, :call, [
               router_b,
               world_id,
               {:fund_step, 1, 777, "competing-b", [at: 400, idempotency_key: "bad-b"]}
             ])

    assert {:ok, %{stopped?: true}} = :peer.call(pgw, Router, :call, [router_b, world_id, :info])

    # Writer C commits cleanly and node_a (rejoined Replica) holds the latest committed state
    assert {:ok, %{result: {^nc, 1}}} =
             :peer.call(pgw, Router, :call, [
               router_c,
               world_id,
               {:fund_step, 1, 350, "v4", [at: 450, idempotency_key: "s4"]}
             ])

    assert {:ok, %{"gold" => 350}} =
             :peer.call(pgw, Router, :call, [
               router_c,
               world_id,
               {:authoritative_get_wallet, 1, [verify_generation: true]}
             ])
  end

  # -- Restoring an older backup after a newer Writer served ------------------

  test "retiring prior Writers fences a newer Writer before restoring an older generation snapshot" do
    table = :rep_restore

    %{gw: {pgw, _}, a: {pa, na, _}, b: {pb, nb, _}, c: {pc, nc, _}} =
      setup_three_node_cluster!("restore", table)

    world_id = Format.generate_world_id()

    # Generation 1 Writer commits pre-backup state and captures a Snapshot
    {:ok, _} =
      :peer.call(pa, @helper_mod, :start_link, [
        [name: :writer_a, table: table, world_id: world_id]
      ])

    router_a = Router.new(placements: %{world_id => {:writer_a, na}})

    assert {:ok, %{result: {^na, 1}}} =
             :peer.call(pgw, Router, :call, [
               router_a,
               world_id,
               {:fund_step, :new, 100, "pre-backup",
                [at: 100, idempotency_key: "pre-backup-1", receipt_result: "ok-pre"]}
             ])

    assert {:ok, snap_gen1} = :peer.call(pgw, Router, :call, [router_a, world_id, :snapshot])
    assert :ok = :peer.call(pgw, Router, :call, [router_a, world_id, :stop_writer])

    # Generation 2 Writer serves newer Steps after the backup (leaving it open to prove fencing)
    {:ok, _} =
      :peer.call(pb, @helper_mod, :start_link, [
        [name: :writer_b, table: table, world_id: world_id]
      ])

    router_b = Router.new(placements: %{world_id => {:writer_b, nb}})

    assert {:ok, %{writer_generation: 2}} =
             :peer.call(pgw, Router, :call, [router_b, world_id, :info])

    assert {:ok, %{result: {^nb, 1}}} =
             :peer.call(pgw, Router, :call, [
               router_b,
               world_id,
               {:fund_step, 1, 999, "post-backup",
                [at: 200, idempotency_key: "post-backup-2", receipt_result: "ok-post"]}
             ])

    # Host retires the World on node_c: advances generation floor to 3, clears state rows,
    # and marks the World retired so ordinary opens fail until restored.
    assert {:ok, 3} = :peer.call(pc, OdgnEcs.Mnesia, :retire_world, [world_id, [table: table]])

    assert {:error, %Error{kind: :authority_required}} =
             :peer.call(pc, OdgnEcs, :open, [
               [backend: OdgnEcs.Mnesia, table: table, world_id: world_id]
             ])

    # Generation 2 Writer B is immediately fenced with :stale_writer
    assert {:error, %Error{kind: :stale_writer}} =
             :peer.call(pgw, Router, :call, [
               router_b,
               world_id,
               {:fund_step, 1, 888, "after-retire", [at: 250, idempotency_key: "late-b"]}
             ])

    # Restoring snap_gen1 on node_c refuses stale generations (2 or 3) and accepts fresh generation 4
    assert {:ok,
            [
              {:error, %Error{kind: :authority_required}},
              {:error, %Error{kind: :authority_required}}
            ], %{writer_generation: 4}} =
             :peer.call(pc, @helper_mod, :restore_in_process, [table, snap_gen1, [2, 3], 4])

    # Open fresh Writer on node_c (advancing to generation 5) and verify restored state and receipt limits
    {:ok, _} =
      :peer.call(pc, @helper_mod, :start_link, [
        [name: :writer_c, table: table, world_id: world_id]
      ])

    router_c = Router.new(placements: %{world_id => {:writer_c, nc}})

    assert {:ok, %{writer_generation: 5, entities: [1], world_time: 100}} =
             :peer.call(pgw, Router, :call, [router_c, world_id, :info])

    assert {:ok, %{"gold" => 100}} =
             :peer.call(pgw, Router, :call, [
               router_c,
               world_id,
               {:authoritative_get_wallet, 1, []}
             ])

    assert {:ok, "pre-backup"} =
             :peer.call(pgw, Router, :call, [router_c, world_id, {:host_get, "order"}])

    # Pre-backup receipt survived and deduplicates; post-backup receipt is absent (restored receipt limit)
    assert {:ok, %{deduplicated: true, receipt: %{result: "ok-pre"}}} =
             :peer.call(pgw, Router, :call, [
               router_c,
               world_id,
               {:fund_step, 1, 555, "dup",
                [at: 300, idempotency_key: "pre-backup-1", receipt_result: "other"]}
             ])

    assert :not_found =
             :peer.call(pgw, Router, :call, [router_c, world_id, {:get_receipt, "post-backup-2"}])

    # Restored Writer C accepts fresh writes while former Writer B remains fenced
    assert {:ok, %{result: {^nc, 1}}} =
             :peer.call(pgw, Router, :call, [
               router_c,
               world_id,
               {:fund_step, 1, 125, "after-restore",
                [at: 350, idempotency_key: "after-restore-1"]}
             ])

    # Default check_authority/1 (no options) immediately catches the superseded Writer B
    assert {:error, %Error{kind: :stale_writer}} =
             :peer.call(pgw, Router, :call, [
               router_b,
               world_id,
               {:authoritative_get_wallet, 1, []}
             ])
  end
end
