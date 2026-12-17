# Runnable 3-node replicated Mnesia failover, partition, and recovery example.
#
# Demonstrates:
#   1. Replicating one World across 3 OTP :peer nodes with majority: true.
#   2. Partitioning the active Writer [A] from the majority [B, C]:
#      isolated Writer A stops serving authoritative reads and aborts writes
#      with :no_majority.
#   3. Explicitly promoting Writer B on the majority [B, C] (advancing
#      writer_generation), updating OdgnEcs.Router, and deduplicating a retried
#      Step receipt.
#   4. Reconnecting Node A (still fenced until resync), explicitly running
#      prepare_resync -> Host Mnesia restart -> complete_resync so Node A
#      rejoins cleanly as a Replica.
#   5. Retiring prior Writers with retire_world/2 and restoring an older
#      backup snapshot with a strictly fresh Writer generation.
#
# Run from impl/elixir/odgn_ecs:
#   mix run examples/mnesia_replicated_failover.exs

alias OdgnEcs.{Error, Format, Mnesia, Router}

writer_source = ~S"""
defmodule OdgnEcs.ReplicatedFailoverExample.Writer do
  use GenServer
  @compile {:no_warn_undefined, :mnesia}

  alias OdgnEcs.{Column, Component, Mnesia}

  @wallet %Component{
    name: "wallet",
    columns: [%Column{name: "gold", type: :int, default: 0}]
  }

  def start_link(opts) do
    name = Keyword.fetch!(opts, :name)
    GenServer.start_link(__MODULE__, opts, name: name)
  end

  def restore_snapshot(table, snapshot, fresh_gen) do
    {:ok, dest} = OdgnEcs.open(backend: Mnesia, table: table)

    case OdgnEcs.restore(snapshot, dest, writer_generation: fresh_gen) do
      {:ok, restored, meta} ->
        :ok = OdgnEcs.close(restored)
        {:ok, meta}

      {:error, _} = err ->
        _ = OdgnEcs.close(dest)
        err
    end
  end

  @impl true
  def init(opts) do
    table = Keyword.fetch!(opts, :table)
    world_id = Keyword.fetch!(opts, :world_id)

    with {:ok, world} <- OdgnEcs.open(backend: Mnesia, table: table, world_id: world_id),
         {:ok, world} <- OdgnEcs.define(world, @wallet),
         :ok <- OdgnEcs.define_collection(world, "audit", :string) do
      {:ok, %{world: world, engine: OdgnEcsEngine.new(world)}}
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
  def handle_call({:fund, eid, gold, key, at}, _from, state) do
    result =
      try do
        OdgnEcsEngine.step(
          state.engine,
          fn step ->
            target =
              if eid == :new do
                {:ok, created} = OdgnEcs.create(step.world)
                created
              else
                eid
              end

            :ok = OdgnEcs.put(step.world, target, "wallet", %{"gold" => gold})
            :ok = OdgnEcs.host_put(step.world, "audit", key, "gold=#{gold}")
            {node(), target}
          end,
          at: at,
          idempotency_key: key,
          receipt_result: "gold=#{gold}"
        )
      catch
        :exit, {:commit_failed, reason} -> {:commit_failed, reason}
      end

    case result do
      {{:ok, out}, next_engine} ->
        {:reply, {:ok, out}, %{state | engine: next_engine}}

      {:commit_failed, reason} ->
        {:reply, {:error, reason}, state}
    end
  end

  def handle_call({:read_gold, eid}, _from, %{world: w} = state) do
    case Mnesia.check_authority(w) do
      :ok -> {:reply, {:ok, OdgnEcs.get(w, eid, "wallet")["gold"]}, state}
      {:error, _} = err -> {:reply, err, state}
    end
  end

  def handle_call(:snapshot, _from, %{world: w} = state) do
    {:reply, OdgnEcs.snapshot(w), state}
  end

  def handle_call(:generation, _from, %{world: w} = state) do
    {:reply, {:ok, Mnesia.writer_generation(w)}, state}
  end

  def handle_call(:stop_writer, _from, state) do
    {:stop, :normal, :ok, state}
  end
end
"""

[{writer_mod, writer_bin}] = Code.compile_string(writer_source, "replicated_failover_writer.ex")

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
        ] ++ pa_args
    })

  {:module, ^writer_mod} =
    :peer.call(peer, :code, :load_binary, [
      writer_mod,
      ~c"replicated_failover_writer.beam",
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
  _wait, _observer, target, 0 ->
    raise "Timed out waiting for #{inspect(target)} to disconnect"

  wait, observer, target, attempts ->
    if target in :peer.call(observer, Node, :list, []) do
      Process.sleep(10)
      wait.(wait, observer, target, attempts - 1)
    else
      :ok
    end
end

wait_for_active = fn
  _wait, _peer, table, expected, 0 ->
    raise "Timed out waiting for active_replicas on #{inspect(table)} to match #{inspect(expected)}"

  wait, peer, table, expected, attempts ->
    actual = :peer.call(peer, :mnesia, :table_info, [table, :active_replicas]) |> Enum.sort()

    if actual == expected do
      :ok
    else
      Process.sleep(10)
      wait.(wait, peer, table, expected, attempts - 1)
    end
end

dir_a = make_temp_dir.(make_temp_dir, "odgn_rep_a")
dir_b = make_temp_dir.(make_temp_dir, "odgn_rep_b")
dir_c = make_temp_dir.(make_temp_dir, "odgn_rep_c")
table = :replicated_world_example

{:ok, peers_agent} = Agent.start(fn -> %{} end)

try do
  # 1. Boot gateway + 3-node Mnesia cluster with majority: true.
  {peer_gw, _} = start_peer.(String.to_atom("odgn_rf_gw_#{tok}"))
  {peer_a, node_a} = start_peer.(String.to_atom("odgn_rf_a_#{tok}"))
  {peer_b, node_b} = start_peer.(String.to_atom("odgn_rf_b_#{tok}"))
  {peer_c, node_c} = start_peer.(String.to_atom("odgn_rf_c_#{tok}"))
  Agent.update(peers_agent, fn _ -> %{gw: peer_gw, a: peer_a, b: peer_b, c: peer_c} end)

  for {p, n} <- [
        {peer_a, node_b},
        {peer_a, node_c},
        {peer_b, node_c},
        {peer_gw, node_a},
        {peer_gw, node_b},
        {peer_gw, node_c}
      ] do
    true = :peer.call(p, Node, :connect, [n])
  end

  :ok = :peer.call(peer_a, Application, :put_env, [:mnesia, :dir, String.to_charlist(dir_a)])
  :ok = :peer.call(peer_b, Application, :put_env, [:mnesia, :dir, String.to_charlist(dir_b)])
  :ok = :peer.call(peer_c, Application, :put_env, [:mnesia, :dir, String.to_charlist(dir_c)])
  :ok = :peer.call(peer_a, :mnesia, :create_schema, [[node_a, node_b, node_c]])
  :ok = :peer.call(peer_a, :mnesia, :start, [])
  :ok = :peer.call(peer_b, :mnesia, :start, [])
  :ok = :peer.call(peer_c, :mnesia, :start, [])

  :ok =
    :peer.call(peer_a, Mnesia, :ensure_tables, [
      [table: table, replicas: [node_a, node_b, node_c]]
    ])

  :ok = :peer.call(peer_b, :mnesia, :wait_for_tables, [[table], 5_000])
  :ok = :peer.call(peer_c, :mnesia, :wait_for_tables, [[table], 5_000])

  world_id = Format.generate_world_id()

  {:ok, _} =
    :peer.call(peer_a, writer_mod, :start_link, [
      [name: :writer_a, table: table, world_id: world_id]
    ])

  router = Router.new(placements: %{world_id => {:writer_a, node_a}})

  {:ok, out1} =
    :peer.call(peer_gw, Router, :call, [router, world_id, {:fund, :new, 100, "step-1", 100}])

  {:ok, backup_gen1} = :peer.call(peer_gw, Router, :call, [router, world_id, :snapshot])

  IO.puts(
    "Gen 1 Writer on #{node_a} committed gold=100 (receipt=#{inspect(out1.receipt.result)})"
  )

  # 2. Partition [node_a] | [node_b, node_c]: isolated Writer A loses majority.
  part_cookie = :"part_#{tok}"
  :peer.call(peer_a, :erlang, :set_cookie, [node_b, part_cookie])
  :peer.call(peer_a, :erlang, :set_cookie, [node_c, part_cookie])
  :peer.call(peer_b, :erlang, :set_cookie, [node_a, part_cookie])
  :peer.call(peer_c, :erlang, :set_cookie, [node_a, part_cookie])
  :peer.call(peer_a, Node, :disconnect, [node_b])
  :peer.call(peer_a, Node, :disconnect, [node_c])
  wait_for_node_down.(wait_for_node_down, peer_b, node_a, 200)
  wait_for_active.(wait_for_active, peer_a, table, [node_a], 200)
  wait_for_active.(wait_for_active, peer_b, table, Enum.sort([node_b, node_c]), 200)

  {:error, %Error{kind: :no_majority}} =
    :peer.call(peer_gw, Router, :call, [router, world_id, {:read_gold, 1}])

  {:error, %Error{kind: :no_majority}} =
    :peer.call(peer_gw, Router, :call, [router, world_id, {:fund, 1, 999, "bad-split", 150}])

  IO.puts("Isolated Writer A refused reads and writes with :no_majority")

  # 3. Explicitly promote Writer B on surviving majority [node_b, node_c].
  {:ok, _} =
    :peer.call(peer_b, writer_mod, :start_link, [
      [name: :writer_b, table: table, world_id: world_id]
    ])

  {:ok, router_b} = Router.place(router, world_id, {:writer_b, node_b}, replace: true)
  {:ok, 2} = :peer.call(peer_gw, Router, :call, [router_b, world_id, :generation])

  {:ok, retry1} =
    :peer.call(peer_gw, Router, :call, [router_b, world_id, {:fund, 1, 999, "step-1", 200}])

  true = retry1.deduplicated

  {:ok, _out2} =
    :peer.call(peer_gw, Router, :call, [router_b, world_id, {:fund, 1, 250, "step-2", 250}])

  IO.puts("Promoted Gen 2 Writer on #{node_b}: deduplicated step-1 and committed gold=250")

  # 4. Reconnect Node A and explicitly resync from majority [node_b, node_c].
  shared = List.to_atom(cookie)
  :peer.call(peer_a, :erlang, :set_cookie, [node_b, shared])
  :peer.call(peer_a, :erlang, :set_cookie, [node_c, shared])
  :peer.call(peer_b, :erlang, :set_cookie, [node_a, shared])
  :peer.call(peer_c, :erlang, :set_cookie, [node_a, shared])
  true = :peer.call(peer_a, Node, :connect, [node_b])
  true = :peer.call(peer_a, Node, :connect, [node_c])

  :ok = :peer.call(peer_gw, Router, :call, [router, world_id, :stop_writer])
  :ok = :peer.call(peer_a, Mnesia, :prepare_resync, [table, [node_b, node_c]])
  :stopped = :peer.call(peer_a, :mnesia, :stop, [])
  :ok = :peer.call(peer_a, :mnesia, :start, [])
  {:ok, %{has_majority?: true}} = :peer.call(peer_a, Mnesia, :complete_resync, [table])
  wait_for_active.(wait_for_active, peer_b, table, Enum.sort([node_a, node_b, node_c]), 200)
  IO.puts("Node A resynced cleanly as a Replica across all 3 nodes")

  # 5. Retire Gen 2 Writer and restore older Gen 1 backup with fresh generation 4.
  {:ok, 3} = :peer.call(peer_c, Mnesia, :retire_world, [world_id, [table: table]])

  {:error, %Error{kind: :stale_writer}} =
    :peer.call(peer_gw, Router, :call, [router_b, world_id, {:fund, 1, 777, "late-b", 300}])

  {:ok, %{writer_generation: 4}} =
    :peer.call(peer_c, writer_mod, :restore_snapshot, [table, backup_gen1, 4])

  {:ok, _} =
    :peer.call(peer_c, writer_mod, :start_link, [
      [name: :writer_c, table: table, world_id: world_id]
    ])

  {:ok, router_c} = Router.place(router_b, world_id, {:writer_c, node_c}, replace: true)
  {:ok, 100} = :peer.call(peer_gw, Router, :call, [router_c, world_id, {:read_gold, 1}])
  {:ok, 5} = :peer.call(peer_gw, Router, :call, [router_c, world_id, :generation])

  IO.puts(
    "Retired Gen 2 Writer (:stale_writer), restored Gen 1 backup at Gen 4, resumed on #{node_c} at Gen 5 with gold=100"
  )
after
  for p <- Agent.get(peers_agent, &Map.values/1), do: stop_peer.(p)
  Agent.stop(peers_agent)
  File.rm_rf!(dir_a)
  File.rm_rf!(dir_b)
  File.rm_rf!(dir_c)
end
