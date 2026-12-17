defmodule OdgnEcs.MnesiaMultiNodeTest do
  use ExUnit.Case, async: false
  @moduletag :distributed
  @compile {:no_warn_undefined, :mnesia}

  alias OdgnEcs.{Error, Format, Router}

  # Compile a self-contained Host Writer GenServer whose BEAM binary we load
  # onto each OTP :peer node without modifying mix.exs elixirc_paths.
  @peer_writer_source ~S"""
  defmodule OdgnEcs.TestPeerWriter do
    use GenServer
    @compile {:no_warn_undefined, :mnesia}

    alias OdgnEcs.{Column, Component, Mnesia, System}

    @wallet %Component{
      name: "wallet",
      columns: [%Column{name: "gold", type: :int, default: 0}]
    }

    def setup_independent_mnesia(dir, table \\ :odgn_ecs_mnesia) do
      {:ok, _} = Application.ensure_all_started(:odgn_ecs)
      _ = :mnesia.stop()
      Application.put_env(:mnesia, :dir, String.to_charlist(dir))

      case :mnesia.create_schema([node()]) do
        :ok -> :ok
        {:error, {_, {:already_exists, _}}} -> :ok
      end

      :ok = :mnesia.start()
      :ok = Mnesia.ensure_tables(table: table)
    end

    def restart_mnesia(dir, table \\ :odgn_ecs_mnesia) do
      {:ok, _} = Application.ensure_all_started(:odgn_ecs)
      _ = :mnesia.stop()
      Application.put_env(:mnesia, :dir, String.to_charlist(dir))
      :ok = :mnesia.start()
      :ok = Mnesia.ensure_tables(table: table)
    end

    def concurrent_calls(router, calls) do
      coordinator = self()

      tasks =
        Enum.map(calls, fn {world_id, {:create_and_fund, amount, kv_val, opts}} ->
          opts_with_barrier = Keyword.put(opts, :barrier, {coordinator, world_id})

          Task.async(fn ->
            OdgnEcs.Router.call(router, world_id, {:create_and_fund, amount, kv_val, opts_with_barrier})
          end)
        end)

      # Wait until every Writer is simultaneously inside its active Step transaction
      # before releasing any of them to commit.
      held =
        Enum.map(calls, fn {world_id, _req} ->
          receive do
            {:in_step, ^world_id, writer_pid} -> writer_pid
          after
            5_000 ->
              raise "Timed out waiting for Writer for #{world_id} to enter Step barrier"
          end
        end)

      Enum.each(held, &send(&1, :release_step))
      Enum.map(tasks, &Task.await/1)
    end

    def start_link(opts) do
      name = Keyword.fetch!(opts, :name)
      GenServer.start_link(__MODULE__, opts, name: name)
    end

    @impl true
    def init(opts) do
      world_id = Keyword.get(opts, :world_id)
      table = Keyword.get(opts, :table, :odgn_ecs_mnesia)

      open_opts =
        [backend: Mnesia, table: table]
        |> then(fn o ->
          if world_id, do: Keyword.put(o, :world_id, world_id), else: o
        end)

      with {:ok, world} <- OdgnEcs.open(open_opts),
           {:ok, world} <- OdgnEcs.define(world, @wallet),
           :ok <- OdgnEcs.define_collection(world, "kv", :string) do
        regen = %System{
          name: "regen",
          every: 100,
          query: [with: ["wallet"]],
          run: fn eids, step ->
            for eid <- eids do
              gold = OdgnEcs.get(step.world, eid, "wallet")["gold"]
              :ok = OdgnEcs.put(step.world, eid, "wallet", %{"gold" => gold + 1})
            end
          end
        }

        :ok = System.arm(world, [regen], Keyword.get(opts, :arm_at, 0))
        engine = OdgnEcsEngine.new(world, systems: [regen])
        {:ok, %{world: world, engine: engine, step_runs: 0}}
      else
        {:error, reason} -> {:stop, reason}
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
        system_runs: OdgnEcs.system_runs(w),
        step_runs: state.step_runs
      }

      {:reply, {:ok, reply}, state}
    end

    def handle_call({:create_and_fund, amount, kv_val, opts}, _from, state) do
      parent = self()
      ran = :atomics.new(1, [])
      {barrier, step_opts} = Keyword.pop(opts, :barrier)

      {{:ok, out}, next_engine} =
        OdgnEcsEngine.step(
          state.engine,
          fn step ->
            :atomics.add(ran, 1, 1)
            {:ok, eid} = OdgnEcs.create(step.world)
            :ok = OdgnEcs.put(step.world, eid, "wallet", %{"gold" => amount})
            :ok = OdgnEcs.host_put(step.world, "kv", "shared", kv_val)

            if barrier do
              {coordinator, tag} = barrier
              send(coordinator, {:in_step, tag, parent})

              receive do
                :release_step -> :ok
              after
                5_000 -> raise "Timed out at Step rendezvous barrier for #{inspect(tag)}"
              end
            end

            {node(), eid, parent}
          end,
          step_opts
        )

      next_runs = state.step_runs + :atomics.get(ran, 1)
      {:reply, {:ok, out}, %{state | engine: next_engine, step_runs: next_runs}}
    end

    def handle_call({:advance, ms}, _from, state) do
      next_engine = OdgnEcsEngine.advance(state.engine, ms)
      {:reply, {:ok, OdgnEcsEngine.world_time(next_engine)}, %{state | engine: next_engine}}
    end

    def handle_call({:get_wallet, eid}, _from, %{world: w} = state) do
      {:reply, {:ok, OdgnEcs.get(w, eid, "wallet")}, state}
    end

    def handle_call({:host_get, key}, _from, %{world: w} = state) do
      {:reply, OdgnEcs.host_get(w, "kv", key), state}
    end

    def handle_call({:get_receipt, key}, _from, %{world: w} = state) do
      {:reply, OdgnEcsEngine.get_receipt(w, key), state}
    end

    def handle_call(:stop_writer, _from, state) do
      {:stop, :normal, :ok, state}
    end
  end
  """

  [{peer_writer_mod, peer_writer_bin}] =
    Code.compile_string(@peer_writer_source, "test_peer_writer.ex")

  @peer_writer_mod peer_writer_mod
  @peer_writer_bin peer_writer_bin

  defp ensure_epmd! do
    _ = :os.cmd(~c"epmd -daemon")
    :ok
  end

  defp random_token do
    :crypto.strong_rand_bytes(6) |> Base.url_encode64(padding: false) |> String.downcase()
  end

  defp random_cookie do
    :crypto.strong_rand_bytes(16) |> Base.url_encode64(padding: false) |> String.to_charlist()
  end

  defp make_unique_dir!(prefix) do
    dir = Path.join(System.tmp_dir!(), "#{prefix}_#{random_token()}")

    case File.mkdir(dir) do
      :ok -> dir
      {:error, :eexist} -> make_unique_dir!(prefix)
      {:error, reason} -> raise "Failed to create dir #{dir}: #{inspect(reason)}"
    end
  end

  defp start_peer!(name_atom, cookie_charlist) do
    pa_args = Enum.flat_map(:code.get_path(), fn p -> [~c"-pa", p] end)

    args =
      [
        ~c"-setcookie",
        cookie_charlist,
        ~c"-kernel",
        ~c"inet_dist_use_interface",
        ~c"{127,0,0,1}",
        ~c"-kernel",
        ~c"prevent_overlapping_partitions",
        ~c"false"
      ] ++
        pa_args

    {:ok, peer, node} =
      :peer.start_link(%{
        name: name_atom,
        host: ~c"127.0.0.1",
        longnames: true,
        connection: :standard_io,
        shutdown: :halt,
        args: args
      })

    {:module, @peer_writer_mod} =
      :peer.call(peer, :code, :load_binary, [
        @peer_writer_mod,
        ~c"test_peer_writer.beam",
        @peer_writer_bin
      ])

    {:ok, _} = :peer.call(peer, Application, :ensure_all_started, [:odgn_ecs])
    {peer, node}
  end

  defp stop_peer_safe(peer) do
    try do
      :peer.stop(peer)
    catch
      :exit, _ -> :ok
    end
  end

  defp wait_for_node_down!(observer_peer, target_node, attempts \\ 200)

  defp wait_for_node_down!(_observer_peer, target_node, 0) do
    flunk("Timed out waiting for #{inspect(target_node)} to disconnect")
  end

  defp wait_for_node_down!(observer_peer, target_node, attempts) do
    if target_node in :peer.call(observer_peer, Node, :list, []) do
      Process.sleep(10)
      wait_for_node_down!(observer_peer, target_node, attempts - 1)
    else
      :ok
    end
  end

  # -- Topology 1: Independent per-node Mnesia schemas ------------------------

  test "runs independent Worlds concurrently on separate OTP nodes with isolated state and independent restarts" do
    ensure_epmd!()
    tok = random_token()
    cookie = random_cookie()
    dir_a = make_unique_dir!("odgn_mn_node_a")
    dir_b = make_unique_dir!("odgn_mn_node_b")

    name_gw = String.to_atom("odgn_gw_#{tok}")
    name_a = String.to_atom("odgn_a_#{tok}")
    name_b = String.to_atom("odgn_b_#{tok}")

    {peer_gw, _node_gw} = start_peer!(name_gw, cookie)
    {peer_a, node_a} = start_peer!(name_a, cookie)
    {peer_b, node_b} = start_peer!(name_b, cookie)

    {:ok, peers_agent} = Agent.start(fn -> %{gw: peer_gw, a: peer_a, b: peer_b} end)

    on_exit(fn ->
      peers = Agent.get(peers_agent, &Map.values/1)
      Agent.stop(peers_agent)
      for p <- peers, do: stop_peer_safe(p)
      File.rm_rf!(dir_a)
      File.rm_rf!(dir_b)
    end)

    # Connect gateway <-> node_a and gateway <-> node_b via Erlang distribution.
    # node_a and node_b keep completely independent local Mnesia schemas.
    assert true == :peer.call(peer_gw, Node, :connect, [node_a])
    assert true == :peer.call(peer_gw, Node, :connect, [node_b])

    assert :ok = :peer.call(peer_a, @peer_writer_mod, :setup_independent_mnesia, [dir_a])
    assert :ok = :peer.call(peer_b, @peer_writer_mod, :setup_independent_mnesia, [dir_b])

    world_id_a = Format.generate_world_id()
    world_id_b = Format.generate_world_id()

    {:ok, _} =
      :peer.call(peer_a, @peer_writer_mod, :start_link, [
        [name: :writer_a, world_id: world_id_a, arm_at: 0]
      ])

    {:ok, _} =
      :peer.call(peer_b, @peer_writer_mod, :start_link, [
        [name: :writer_b, world_id: world_id_b, arm_at: 0]
      ])

    # Build Host-controlled Router on gateway mapping World ID -> {Writer, node}
    router =
      Router.new(
        placements: %{
          world_id_a => {:writer_a, node_a},
          world_id_b => {:writer_b, node_b}
        }
      )

    # Exercise concurrent Steps on both Worlds with overlapping Entity IDs (1)
    # and the exact same Idempotency key ("purchase-1"), routed by World ID from gateway.
    [res_a, res_b] =
      :peer.call(peer_gw, @peer_writer_mod, :concurrent_calls, [
        router,
        [
          {world_id_a,
           {:create_and_fund, 100, "from-a",
            [at: 150, idempotency_key: "purchase-1", receipt_result: "receipt-a"]}},
          {world_id_b,
           {:create_and_fund, 500, "from-b",
            [at: 450, idempotency_key: "purchase-1", receipt_result: "receipt-b"]}}
        ]
      ])

    assert {:ok, %{result: {^node_a, 1, _}, deduplicated: false, receipt: %{result: "receipt-a"}}} =
             res_a

    assert {:ok, %{result: {^node_b, 1, _}, deduplicated: false, receipt: %{result: "receipt-b"}}} =
             res_b

    # Advance System schedules independently (world_a at 250 -> regen fires once; world_b stays at 450)
    assert {:ok, 250} = :peer.call(peer_gw, Router, :call, [router, world_id_a, {:advance, 250}])

    # Verify overlapping Entity ID 1, Host data, System runs and receipts stay isolated
    assert {:ok, %{"gold" => 101}} =
             :peer.call(peer_gw, Router, :call, [router, world_id_a, {:get_wallet, 1}])

    assert {:ok, %{"gold" => 500}} =
             :peer.call(peer_gw, Router, :call, [router, world_id_b, {:get_wallet, 1}])

    assert {:ok, "from-a"} =
             :peer.call(peer_gw, Router, :call, [router, world_id_a, {:host_get, "shared"}])

    assert {:ok, "from-b"} =
             :peer.call(peer_gw, Router, :call, [router, world_id_b, {:host_get, "shared"}])

    assert {:ok, %{result: "receipt-a", world_time: 150}} =
             :peer.call(peer_gw, Router, :call, [router, world_id_a, {:get_receipt, "purchase-1"}])

    assert {:ok, %{result: "receipt-b", world_time: 450}} =
             :peer.call(peer_gw, Router, :call, [router, world_id_b, {:get_receipt, "purchase-1"}])

    # Stop node_a completely: world_a becomes unreachable while world_b remains fully usable
    stop_peer_safe(peer_a)
    Agent.update(peers_agent, &Map.delete(&1, :a))
    wait_for_node_down!(peer_gw, node_a)

    assert {:error, %Error{kind: :writer_unreachable}} =
             :peer.call(peer_gw, Router, :call, [router, world_id_a, :info])

    assert {:ok, %{result: {^node_b, 2, _}}} =
             :peer.call(peer_gw, Router, :call, [
               router,
               world_id_b,
               {:create_and_fund, 750, "still-alive", [at: 600, idempotency_key: "step-b-2"]}
             ])

    assert {:ok, 600} = :peer.call(peer_gw, Router, :call, [router, world_id_b, {:advance, 600}])

    assert {:ok, %{entities: [1, 2], writer_generation: 1, system_runs: %{"regen" => 600}}} =
             :peer.call(peer_gw, Router, :call, [router, world_id_b, :info])

    # Independently restart node_a from its disk-backed Mnesia directory and reopen world_id_a
    {peer_a2, ^node_a} = start_peer!(name_a, cookie)
    Agent.update(peers_agent, &Map.put(&1, :a, peer_a2))
    assert true == :peer.call(peer_gw, Node, :connect, [node_a])
    assert :ok = :peer.call(peer_a2, @peer_writer_mod, :restart_mnesia, [dir_a])

    {:ok, _} =
      :peer.call(peer_a2, @peer_writer_mod, :start_link, [
        [name: :writer_a, world_id: world_id_a, arm_at: 0]
      ])

    # World A preserved its World ID, committed state, and deduplicates retried Idempotency key
    assert {:ok,
            %{
              node: ^node_a,
              world_id: ^world_id_a,
              writer_generation: 2,
              entities: [1],
              world_time: 250,
              system_runs: %{"regen" => 250}
            }} = :peer.call(peer_gw, Router, :call, [router, world_id_a, :info])

    assert {:ok, %{"gold" => 101}} =
             :peer.call(peer_gw, Router, :call, [router, world_id_a, {:get_wallet, 1}])

    assert {:ok, "from-a"} =
             :peer.call(peer_gw, Router, :call, [router, world_id_a, {:host_get, "shared"}])

    assert {:ok, %{deduplicated: true, receipt: %{result: "receipt-a", world_time: 150}}} =
             :peer.call(peer_gw, Router, :call, [
               router,
               world_id_a,
               {:create_and_fund, 999, "must-not-run",
                [at: 900, idempotency_key: "purchase-1", receipt_result: "other"]}
             ])

    # Confirm the retried Step did not execute application code on the restarted Writer
    assert {:ok, %{step_runs: 0, entities: [1]}} =
             :peer.call(peer_gw, Router, :call, [router, world_id_a, :info])

    # Now independently stop and restart node_b while node_a continues running Steps
    stop_peer_safe(peer_b)
    Agent.update(peers_agent, &Map.delete(&1, :b))
    wait_for_node_down!(peer_gw, node_b)

    assert {:error, %Error{kind: :writer_unreachable}} =
             :peer.call(peer_gw, Router, :call, [router, world_id_b, :info])

    assert {:ok, %{result: {^node_a, 2, _}}} =
             :peer.call(peer_gw, Router, :call, [
               router,
               world_id_a,
               {:create_and_fund, 200, "after-b-down", [at: 300, idempotency_key: "step-a-2"]}
             ])

    {peer_b2, ^node_b} = start_peer!(name_b, cookie)
    Agent.update(peers_agent, &Map.put(&1, :b, peer_b2))
    assert true == :peer.call(peer_gw, Node, :connect, [node_b])
    assert :ok = :peer.call(peer_b2, @peer_writer_mod, :restart_mnesia, [dir_b])

    {:ok, _} =
      :peer.call(peer_b2, @peer_writer_mod, :start_link, [
        [name: :writer_b, world_id: world_id_b, arm_at: 0]
      ])

    assert {:ok, %{world_id: ^world_id_b, writer_generation: 2, entities: [1, 2]}} =
             :peer.call(peer_gw, Router, :call, [router, world_id_b, :info])
  end

  # -- Topology 2: Shared Mnesia cluster with node-local un-replicated tables -

  test "isolates independent Worlds in node-local tables inside a shared Mnesia cluster and refuses remote-only opens" do
    ensure_epmd!()
    tok = random_token()
    cookie = random_cookie()
    dir_a = make_unique_dir!("odgn_cluster_a")
    dir_b = make_unique_dir!("odgn_cluster_b")

    name_a = String.to_atom("odgn_ca_#{tok}")
    name_b = String.to_atom("odgn_cb_#{tok}")

    {peer_a, node_a} = start_peer!(name_a, cookie)
    {peer_b, node_b} = start_peer!(name_b, cookie)

    {:ok, peers_agent} = Agent.start(fn -> %{a: peer_a, b: peer_b} end)

    on_exit(fn ->
      peers = Agent.get(peers_agent, &Map.values/1)
      Agent.stop(peers_agent)
      for p <- peers, do: stop_peer_safe(p)
      File.rm_rf!(dir_a)
      File.rm_rf!(dir_b)
    end)

    assert true == :peer.call(peer_a, Node, :connect, [node_b])

    # Configure one shared Mnesia schema across [node_a, node_b]
    :ok = :peer.call(peer_a, Application, :put_env, [:mnesia, :dir, String.to_charlist(dir_a)])
    :ok = :peer.call(peer_b, Application, :put_env, [:mnesia, :dir, String.to_charlist(dir_b)])
    assert :ok = :peer.call(peer_a, :mnesia, :create_schema, [[node_a, node_b]])
    assert :ok = :peer.call(peer_a, :mnesia, :start, [])
    assert :ok = :peer.call(peer_b, :mnesia, :start, [])

    # Each node creates its own un-replicated node-local table
    assert :ok = :peer.call(peer_a, OdgnEcs.Mnesia, :ensure_tables, [[table: :worlds_node_a]])
    assert :ok = :peer.call(peer_b, OdgnEcs.Mnesia, :ensure_tables, [[table: :worlds_node_b]])

    assert [^node_a] = :peer.call(peer_a, :mnesia, :table_info, [:worlds_node_a, :disc_copies])
    assert [^node_b] = :peer.call(peer_b, :mnesia, :table_info, [:worlds_node_b, :disc_copies])

    # Opening node_a's un-replicated table from node_b fails immediately with a clear remote-copy error
    assert {:error, %Error{kind: :mnesia, message: msg}} =
             :peer.call(peer_b, OdgnEcs, :open, [[backend: OdgnEcs.Mnesia, table: :worlds_node_a]])

    assert msg =~ "no local copy"
    assert msg =~ inspect(node_a)

    # Start independent Writers on each node's local table
    world_id_a = Format.generate_world_id()
    world_id_b = Format.generate_world_id()

    {:ok, _} =
      :peer.call(peer_a, @peer_writer_mod, :start_link, [
        [name: :writer_a, world_id: world_id_a, table: :worlds_node_a]
      ])

    {:ok, _} =
      :peer.call(peer_b, @peer_writer_mod, :start_link, [
        [name: :writer_b, world_id: world_id_b, table: :worlds_node_b]
      ])

    router =
      Router.new(
        placements: %{
          world_id_a => {:writer_a, node_a},
          world_id_b => {:writer_b, node_b}
        }
      )

    assert {:ok, %{result: {^node_a, 1, _}}} =
             :peer.call(peer_b, Router, :call, [
               router,
               world_id_a,
               {:create_and_fund, 40, "cluster-a", [at: 100, idempotency_key: "k1"]}
             ])

    assert {:ok, %{result: {^node_b, 1, _}}} =
             :peer.call(peer_a, Router, :call, [
               router,
               world_id_b,
               {:create_and_fund, 80, "cluster-b", [at: 100, idempotency_key: "k1"]}
             ])

    # Deleting node_a's un-replicated World from node_b must refuse (no local copy)
    # rather than bypassing node_a's WriterLock and erasing node_a's World.
    assert {:error, %Error{kind: :mnesia, message: del_msg}} =
             :peer.call(peer_b, OdgnEcs.Mnesia, :delete_world, [
               world_id_a,
               [table: :worlds_node_a]
             ])

    assert del_msg =~ "no local copy"
    assert del_msg =~ inspect(node_a)

    assert {:ok, %{"gold" => 40}} =
             :peer.call(peer_b, Router, :call, [router, world_id_a, {:get_wallet, 1}])

    # Stop node_a: node_b's un-replicated table stays readable and writable,
    # and attempting to open or delete node_a's table from node_b fails immediately (no hang).
    stop_peer_safe(peer_a)
    Agent.update(peers_agent, &Map.delete(&1, :a))
    wait_for_node_down!(peer_b, node_a)

    assert {:error, %Error{kind: :mnesia, message: down_msg}} =
             :peer.call(peer_b, OdgnEcs, :open, [
               [backend: OdgnEcs.Mnesia, table: :worlds_node_a, timeout: 5_000]
             ])

    assert down_msg =~ "no local copy"

    assert {:error, %Error{kind: :mnesia, message: down_del_msg}} =
             :peer.call(peer_b, OdgnEcs.Mnesia, :delete_world, [
               world_id_a,
               [table: :worlds_node_a, timeout: 5_000]
             ])

    assert down_del_msg =~ "no local copy"

    assert {:ok, %{result: {^node_b, 2, _}}} =
             :peer.call(peer_b, Router, :call, [
               router,
               world_id_b,
               {:create_and_fund, 90, "while-a-down", [at: 200, idempotency_key: "k2"]}
             ])

    # Restart node_a and verify world_id_a survived in :worlds_node_a
    {peer_a2, ^node_a} = start_peer!(name_a, cookie)
    Agent.update(peers_agent, &Map.put(&1, :a, peer_a2))
    assert true == :peer.call(peer_a2, Node, :connect, [node_b])
    assert :ok = :peer.call(peer_a2, @peer_writer_mod, :restart_mnesia, [dir_a, :worlds_node_a])

    {:ok, _} =
      :peer.call(peer_a2, @peer_writer_mod, :start_link, [
        [name: :writer_a, world_id: world_id_a, table: :worlds_node_a]
      ])

    assert {:ok, %{world_id: ^world_id_a, writer_generation: 2, entities: [1]}} =
             :peer.call(peer_b, Router, :call, [router, world_id_a, :info])

    assert {:ok, %{"gold" => 40}} =
             :peer.call(peer_b, Router, :call, [router, world_id_a, {:get_wallet, 1}])
  end

  # -- Shared table isolation under concurrent Writers ------------------------

  test "isolates concurrent Writers sharing one Mnesia table with overlapping Entity IDs, Host keys, Systems and Idempotency keys" do
    ensure_epmd!()
    tok = random_token()
    cookie = random_cookie()
    dir = make_unique_dir!("odgn_shared_tbl")

    name_gw = String.to_atom("odgn_sgw_#{tok}")
    name_host = String.to_atom("odgn_shost_#{tok}")

    {peer_gw, _node_gw} = start_peer!(name_gw, cookie)
    {peer_host, node_host} = start_peer!(name_host, cookie)

    {:ok, peers_agent} = Agent.start(fn -> %{gw: peer_gw, host: peer_host} end)

    on_exit(fn ->
      peers = Agent.get(peers_agent, &Map.values/1)
      Agent.stop(peers_agent)
      for p <- peers, do: stop_peer_safe(p)
      File.rm_rf!(dir)
    end)

    assert true == :peer.call(peer_gw, Node, :connect, [node_host])
    assert :ok = :peer.call(peer_host, @peer_writer_mod, :setup_independent_mnesia, [dir])

    world_id_1 = Format.generate_world_id()
    world_id_2 = Format.generate_world_id()

    # Both Writers share the exact same :odgn_ecs_mnesia table on node_host
    {:ok, _} =
      :peer.call(peer_host, @peer_writer_mod, :start_link, [
        [name: :shared_writer_1, world_id: world_id_1, arm_at: 0]
      ])

    {:ok, _} =
      :peer.call(peer_host, @peer_writer_mod, :start_link, [
        [name: :shared_writer_2, world_id: world_id_2, arm_at: 0]
      ])

    router =
      Router.new(
        placements: %{
          world_id_1 => {:shared_writer_1, node_host},
          world_id_2 => {:shared_writer_2, node_host}
        }
      )

    # Rendezvous barrier forces both Steps to overlap in-flight in the same Mnesia table
    [res_1, res_2] =
      :peer.call(peer_gw, @peer_writer_mod, :concurrent_calls, [
        router,
        [
          {world_id_1,
           {:create_and_fund, 111, "shared-1",
            [at: 150, idempotency_key: "purchase-1", receipt_result: "r1"]}},
          {world_id_2,
           {:create_and_fund, 222, "shared-2",
            [at: 350, idempotency_key: "purchase-1", receipt_result: "r2"]}}
        ]
      ])

    assert {:ok, %{result: {^node_host, 1, _}, deduplicated: false, receipt: %{result: "r1"}}} =
             res_1

    assert {:ok, %{result: {^node_host, 1, _}, deduplicated: false, receipt: %{result: "r2"}}} =
             res_2

    assert {:ok, 250} = :peer.call(peer_gw, Router, :call, [router, world_id_1, {:advance, 250}])

    assert {:ok, %{"gold" => 112}} =
             :peer.call(peer_gw, Router, :call, [router, world_id_1, {:get_wallet, 1}])

    assert {:ok, %{"gold" => 222}} =
             :peer.call(peer_gw, Router, :call, [router, world_id_2, {:get_wallet, 1}])

    assert {:ok, "shared-1"} =
             :peer.call(peer_gw, Router, :call, [router, world_id_1, {:host_get, "shared"}])

    assert {:ok, "shared-2"} =
             :peer.call(peer_gw, Router, :call, [router, world_id_2, {:host_get, "shared"}])

    assert {:ok, %{result: "r1", world_time: 150}} =
             :peer.call(peer_gw, Router, :call, [router, world_id_1, {:get_receipt, "purchase-1"}])

    assert {:ok, %{result: "r2", world_time: 350}} =
             :peer.call(peer_gw, Router, :call, [router, world_id_2, {:get_receipt, "purchase-1"}])

    # Restart node_host and verify both Worlds survive cleanly side-by-side in the same table
    stop_peer_safe(peer_host)
    Agent.update(peers_agent, &Map.delete(&1, :host))
    wait_for_node_down!(peer_gw, node_host)

    {peer_host2, ^node_host} = start_peer!(name_host, cookie)
    Agent.update(peers_agent, &Map.put(&1, :host, peer_host2))
    assert true == :peer.call(peer_gw, Node, :connect, [node_host])
    assert :ok = :peer.call(peer_host2, @peer_writer_mod, :restart_mnesia, [dir])

    {:ok, _} =
      :peer.call(peer_host2, @peer_writer_mod, :start_link, [
        [name: :shared_writer_1, world_id: world_id_1, arm_at: 0]
      ])

    {:ok, _} =
      :peer.call(peer_host2, @peer_writer_mod, :start_link, [
        [name: :shared_writer_2, world_id: world_id_2, arm_at: 0]
      ])

    assert {:ok, %{"gold" => 112}} =
             :peer.call(peer_gw, Router, :call, [router, world_id_1, {:get_wallet, 1}])

    assert {:ok, %{"gold" => 222}} =
             :peer.call(peer_gw, Router, :call, [router, world_id_2, {:get_wallet, 1}])

    assert {:ok, %{result: "r1", world_time: 150}} =
             :peer.call(peer_gw, Router, :call, [router, world_id_1, {:get_receipt, "purchase-1"}])

    assert {:ok, %{result: "r2", world_time: 350}} =
             :peer.call(peer_gw, Router, :call, [router, world_id_2, {:get_receipt, "purchase-1"}])
  end
end
