# Runnable single-node Mnesia persistence example.
#
# Run from impl/elixir/odgn_ecs:
#   mix run examples/mnesia_single_node.exs
#   mix run examples/mnesia_single_node.exs /tmp/my_odgn_mnesia_dir

Mix.ensure_application!(:mnesia)

alias OdgnEcs.{Column, Component, Mnesia}

make_temp_dir = fn make_temp_dir ->
  token = :crypto.strong_rand_bytes(12) |> Base.url_encode64(padding: false)
  path = Path.join(System.tmp_dir!(), "odgn_ecs_mnesia_example_#{token}")

  case File.mkdir(path) do
    :ok -> path
    {:error, :eexist} -> make_temp_dir.(make_temp_dir)
    {:error, reason} -> raise "Failed to create temp directory #{path}: #{inspect(reason)}"
  end
end

{dir, cleanup?} =
  case System.argv() do
    [custom_dir | _] ->
      File.mkdir_p!(custom_dir)
      {custom_dir, false}

    [] ->
      {make_temp_dir.(make_temp_dir), true}
  end

try do
  # 1. Host configures :dir, creates the on-disk schema once, and starts Mnesia.
  _ = :mnesia.stop()
  Application.put_env(:mnesia, :dir, String.to_charlist(dir))

  case :mnesia.create_schema([node()]) do
    :ok -> :ok
    {:error, {_, {:already_exists, _}}} -> :ok
  end

  :ok = :mnesia.start()
  :ok = Mnesia.ensure_tables()

  # 2. Open a persistent World on Mnesia and commit a Step with an Idempotency key.
  {:ok, world} = OdgnEcs.open(backend: Mnesia)
  world_id = OdgnEcs.world_id(world)

  wallet = %Component{
    name: "wallet",
    columns: [%Column{name: "gold", type: :int, default: 0}]
  }

  {:ok, world} = OdgnEcs.define(world, wallet)
  {:ok, hero} = OdgnEcs.create(world)
  :ok = OdgnEcs.put(world, hero, "wallet", %{"gold" => 100})
  :ok = OdgnEcs.define_collection(world, "audit", :string)

  engine = OdgnEcsEngine.new(world)

  {{:ok, step_out}, _engine} =
    OdgnEcsEngine.step(
      engine,
      fn step ->
        :ok = OdgnEcs.put(step.world, hero, "wallet", %{"gold" => 75})
        :ok = OdgnEcs.host_put(step.world, "audit", "purchase-1", %{"item" => "lantern"})
        :bought
      end,
      at: 1_000,
      idempotency_key: "purchase-1",
      receipt_result: %{"item" => "lantern"}
    )

  IO.puts(
    "Committed World #{world_id} (generation #{Mnesia.writer_generation(world)}): " <>
      "result=#{inspect(step_out.result)}, gold=#{OdgnEcs.get(world, hero, "wallet")["gold"]}"
  )

  # 3. Clean shutdown and disk-backed restart.
  :ok = OdgnEcs.close(world)
  :stopped = :mnesia.stop()
  :ok = :mnesia.start()
  :ok = Mnesia.ensure_tables()

  # 4. Reopen the same World by World ID and verify persistence + retry deduplication.
  {:ok, reopened} = OdgnEcs.open(backend: Mnesia, world_id: world_id)
  %{"gold" => 75} = OdgnEcs.get(reopened, hero, "wallet")
  {:ok, %{"item" => "lantern"}} = OdgnEcs.host_get(reopened, "audit", "purchase-1")

  reopened_engine = OdgnEcsEngine.new(reopened)

  {{:ok, retry_out}, _reopened_engine} =
    OdgnEcsEngine.step(
      reopened_engine,
      fn _step -> raise "retried Step must not re-run after restart" end,
      at: 2_000,
      idempotency_key: "purchase-1"
    )

  true = retry_out.deduplicated

  IO.puts(
    "Reopened World #{world_id} after restart (generation #{Mnesia.writer_generation(reopened)}): " <>
      "gold=75, deduplicated=#{retry_out.deduplicated}, receipt=#{inspect(retry_out.receipt)}"
  )

  :ok = OdgnEcs.close(reopened)
  :stopped = :mnesia.stop()
after
  _ = :mnesia.stop()
  if cleanup?, do: File.rm_rf!(dir)
end
