# Runnable two-World, two-Writer multi-node Mnesia example.
#
# Demonstrates Host-controlled placement and routing (`OdgnEcs.Router`) of two
# independent Worlds on separate OTP nodes without replicating either World,
# overlapping Entity IDs and Idempotency keys, stopping one node while the
# other keeps serving Steps, and independent disk-backed restarts.
#
# Run from impl/elixir/odgn_ecs:
#   mix run examples/mnesia_multi_node.exs

alias OdgnEcs.{Error, Format, Router}

writer_source = ~S"""
defmodule OdgnEcs.MultiNodeExample.Writer do
  use GenServer
  @compile {:no_warn_undefined, :mnesia}

  alias OdgnEcs.{Column, Component, Mnesia}

  @wallet %Component{
    name: "wallet",
    columns: [%Column{name: "gold", type: :int, default: 0}]
  }

  def setup_mnesia(dir) do
    {:ok, _} = Application.ensure_all_started(:odgn_ecs)
    _ = :mnesia.stop()
    Application.put_env(:mnesia, :dir, String.to_charlist(dir))

    case :mnesia.create_schema([node()]) do
      :ok -> :ok
      {:error, {_, {:already_exists, _}}} -> :ok
    end

    :ok = :mnesia.start()
    :ok = Mnesia.ensure_tables()
  end

  def restart_mnesia(dir) do
    {:ok, _} = Application.ensure_all_started(:odgn_ecs)
    _ = :mnesia.stop()
    Application.put_env(:mnesia, :dir, String.to_charlist(dir))
    :ok = :mnesia.start()
    :ok = Mnesia.ensure_tables()
  end

  def start_link(opts) do
    name = Keyword.fetch!(opts, :name)
    GenServer.start_link(__MODULE__, opts, name: name)
  end

  @impl true
  def init(opts) do
    world_id = Keyword.fetch!(opts, :world_id)

    with {:ok, world} <- OdgnEcs.open(backend: Mnesia, world_id: world_id),
         {:ok, world} <- OdgnEcs.define(world, @wallet),
         :ok <- OdgnEcs.define_collection(world, "audit", :string) do
      engine = OdgnEcsEngine.new(world)
      {:ok, %{world: world, engine: engine}}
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
  def handle_call({:fund, amount, label, key, at}, _from, state) do
    {{:ok, out}, next_engine} =
      OdgnEcsEngine.step(
        state.engine,
        fn step ->
          {:ok, eid} = OdgnEcs.create(step.world)
          :ok = OdgnEcs.put(step.world, eid, "wallet", %{"gold" => amount})
          :ok = OdgnEcs.host_put(step.world, "audit", key, label)
          {node(), eid}
        end,
        at: at,
        idempotency_key: key,
        receipt_result: label
      )

    {:reply, {:ok, out}, %{state | engine: next_engine}}
  end

  def handle_call(:summary, _from, %{world: w} = state) do
    {:ok, entries} = OdgnEcs.host_scan(w, "audit")

    summary = %{
      node: node(),
      world_id: OdgnEcs.world_id(w),
      generation: Mnesia.writer_generation(w),
      entities: OdgnEcs.entities(w),
      audit: entries
    }

    {:reply, {:ok, summary}, state}
  end
end
"""

[{writer_mod, writer_bin}] = Code.compile_string(writer_source, "multi_node_example_writer.ex")

make_temp_dir = fn make_temp_dir, prefix ->
  token = :crypto.strong_rand_bytes(12) |> Base.url_encode64(padding: false)
  path = Path.join(System.tmp_dir!(), "#{prefix}_#{token}")

  case File.mkdir(path) do
    :ok -> path
    {:error, :eexist} -> make_temp_dir.(make_temp_dir, prefix)
    {:error, reason} -> raise "Failed to create temp directory #{path}: #{inspect(reason)}"
  end
end

_ = :os.cmd(~c"epmd -daemon")
tok = :crypto.strong_rand_bytes(6) |> Base.url_encode64(padding: false) |> String.downcase()

cookie =
  :crypto.strong_rand_bytes(16) |> Base.url_encode64(padding: false) |> String.to_charlist()

pa_args = Enum.flat_map(:code.get_path(), fn p -> [~c"-pa", p] end)

start_peer = fn name ->
  {:ok, peer, node} =
    :peer.start_link(%{
      name: name,
      host: ~c"127.0.0.1",
      longnames: true,
      connection: :standard_io,
      shutdown: :halt,
      args:
        [
          ~c"-setcookie",
          cookie,
          ~c"-kernel",
          ~c"inet_dist_use_interface",
          ~c"{127,0,0,1}",
          ~c"-kernel",
          ~c"prevent_overlapping_partitions",
          ~c"false"
        ] ++
          pa_args
    })

  {:module, ^writer_mod} =
    :peer.call(peer, :code, :load_binary, [
      writer_mod,
      ~c"multi_node_example_writer.beam",
      writer_bin
    ])

  {:ok, _} = :peer.call(peer, Application, :ensure_all_started, [:odgn_ecs])
  {peer, node}
end

stop_peer = fn peer ->
  try do
    :peer.stop(peer)
  catch
    :exit, _ -> :ok
  end
end

wait_for_node_down = fn
  _wait_for_node_down, _observer, target, 0 ->
    raise "Timed out waiting for #{inspect(target)} to disconnect"

  wait_for_node_down, observer, target, attempts ->
    if target in :peer.call(observer, Node, :list, []) do
      Process.sleep(10)
      wait_for_node_down.(wait_for_node_down, observer, target, attempts - 1)
    else
      :ok
    end
end

dir_a = make_temp_dir.(make_temp_dir, "odgn_ex_node_a")
dir_b = make_temp_dir.(make_temp_dir, "odgn_ex_node_b")
name_gw = String.to_atom("odgn_ex_gw_#{tok}")
name_a = String.to_atom("odgn_ex_a_#{tok}")
name_b = String.to_atom("odgn_ex_b_#{tok}")

{:ok, peers_agent} = Agent.start(fn -> %{} end)

try do
  # 1. Start gateway + two independent World nodes (independent local Mnesia schemas).
  {peer_gw, _node_gw} = start_peer.(name_gw)
  {peer_a, node_a} = start_peer.(name_a)
  {peer_b, node_b} = start_peer.(name_b)
  Agent.update(peers_agent, fn _ -> %{gw: peer_gw, a: peer_a, b: peer_b} end)

  true = :peer.call(peer_gw, Node, :connect, [node_a])
  true = :peer.call(peer_gw, Node, :connect, [node_b])
  :ok = :peer.call(peer_a, writer_mod, :setup_mnesia, [dir_a])
  :ok = :peer.call(peer_b, writer_mod, :setup_mnesia, [dir_b])

  # 2. Place two independent Worlds on separate nodes using World IDs independent of node names.
  world_a = Format.generate_world_id()
  world_b = Format.generate_world_id()

  {:ok, _} = :peer.call(peer_a, writer_mod, :start_link, [[name: :writer_a, world_id: world_a]])
  {:ok, _} = :peer.call(peer_b, writer_mod, :start_link, [[name: :writer_b, world_id: world_b]])

  router =
    Router.new(
      placements: %{
        world_a => {:writer_a, node_a},
        world_b => {:writer_b, node_b}
      }
    )

  # 3. Route Steps with overlapping Entity ID (1) and Idempotency key ("purchase-1").
  {:ok, out_a} =
    :peer.call(peer_gw, Router, :call, [
      router,
      world_a,
      {:fund, 100, "world-a", "purchase-1", 100}
    ])

  {:ok, out_b} =
    :peer.call(peer_gw, Router, :call, [
      router,
      world_b,
      {:fund, 500, "world-b", "purchase-1", 200}
    ])

  IO.puts(
    "World A (#{world_a}) on #{node_a}: #{inspect(out_a.result)}, receipt=#{inspect(out_a.receipt.result)}"
  )

  IO.puts(
    "World B (#{world_b}) on #{node_b}: #{inspect(out_b.result)}, receipt=#{inspect(out_b.receipt.result)}"
  )

  # 4. Stop Node A while World B keeps accepting Steps on Node B.
  stop_peer.(peer_a)
  Agent.update(peers_agent, &Map.delete(&1, :a))
  wait_for_node_down.(wait_for_node_down, peer_gw, node_a, 200)

  {:error, %Error{kind: :writer_unreachable}} =
    :peer.call(peer_gw, Router, :call, [router, world_a, :summary])

  {:ok, out_b2} =
    :peer.call(peer_gw, Router, :call, [
      router,
      world_b,
      {:fund, 750, "world-b-2", "purchase-2", 300}
    ])

  IO.puts("While Node A is down, World B committed entity #{elem(out_b2.result, 1)}")

  # 5. Restart Node A independently and verify persisted World A state and deduplication.
  {peer_a2, ^node_a} = start_peer.(name_a)
  Agent.update(peers_agent, &Map.put(&1, :a, peer_a2))
  true = :peer.call(peer_gw, Node, :connect, [node_a])
  :ok = :peer.call(peer_a2, writer_mod, :restart_mnesia, [dir_a])
  {:ok, _} = :peer.call(peer_a2, writer_mod, :start_link, [[name: :writer_a, world_id: world_a]])

  {:ok, summary_a} = :peer.call(peer_gw, Router, :call, [router, world_a, :summary])

  {:ok, retry_a} =
    :peer.call(peer_gw, Router, :call, [router, world_a, {:fund, 999, "dup", "purchase-1", 400}])

  true = retry_a.deduplicated
  2 = summary_a.generation

  IO.puts(
    "Restarted Node A: world_id=#{summary_a.world_id}, generation=#{summary_a.generation}, " <>
      "entities=#{inspect(summary_a.entities)}, deduplicated=#{retry_a.deduplicated}"
  )

  # 6. Stop Node B while Node A keeps accepting Steps, then restart Node B independently.
  stop_peer.(peer_b)
  Agent.update(peers_agent, &Map.delete(&1, :b))
  wait_for_node_down.(wait_for_node_down, peer_gw, node_b, 200)

  {:error, %Error{kind: :writer_unreachable}} =
    :peer.call(peer_gw, Router, :call, [router, world_b, :summary])

  {:ok, out_a2} =
    :peer.call(peer_gw, Router, :call, [
      router,
      world_a,
      {:fund, 250, "world-a-2", "purchase-a-2", 500}
    ])

  IO.puts("While Node B is down, World A committed entity #{elem(out_a2.result, 1)}")

  {peer_b2, ^node_b} = start_peer.(name_b)
  Agent.update(peers_agent, &Map.put(&1, :b, peer_b2))
  true = :peer.call(peer_gw, Node, :connect, [node_b])
  :ok = :peer.call(peer_b2, writer_mod, :restart_mnesia, [dir_b])
  {:ok, _} = :peer.call(peer_b2, writer_mod, :start_link, [[name: :writer_b, world_id: world_b]])

  {:ok, summary_b} = :peer.call(peer_gw, Router, :call, [router, world_b, :summary])

  {:ok, retry_b} =
    :peer.call(peer_gw, Router, :call, [router, world_b, {:fund, 999, "dup", "purchase-1", 600}])

  true = retry_b.deduplicated
  2 = summary_b.generation
  [1, 2] = summary_b.entities

  IO.puts(
    "Restarted Node B: world_id=#{summary_b.world_id}, generation=#{summary_b.generation}, " <>
      "entities=#{inspect(summary_b.entities)}, deduplicated=#{retry_b.deduplicated}"
  )
after
  for p <- Agent.get(peers_agent, &Map.values/1), do: stop_peer.(p)
  Agent.stop(peers_agent)
  File.rm_rf!(dir_a)
  File.rm_rf!(dir_b)
end
