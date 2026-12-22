# Long-lived Elixir conformance worker speaking JSON lines on stdin/stdout.
# Run with `mix run --no-compile ../../tools/conformance/worker-elixir.exs`
# from `impl/elixir/odgn_ecs_sqlite`.
# Serves `elixir-memory`, `elixir-sqlite`, and `elixir-mnesia`.

Logger.configure(level: :none)

root = Path.expand("../..", __DIR__)
Code.require_file(Path.join(root, "impl/elixir/odgn_ecs/test/support/conformance_runner.exs"))
Code.require_file(Path.join(root, "impl/elixir/odgn_ecs/test/support/mnesia_env.exs"))

defmodule OdgnEcs.ConformanceWorker do
  @protocol_version 1
  @backends ["elixir-memory", "elixir-sqlite", "elixir-mnesia"]

  def main do
    OdgnEcs.MnesiaTestEnv.setup!("odgn_ecs_conformance")

    try do
      write_line(%{"protocol" => @protocol_version, "backends" => @backends})
      loop()
    after
      OdgnEcs.MnesiaTestEnv.cleanup!()
    end
  end

  defp loop do
    case IO.read(:stdio, :line) do
      :eof ->
        :ok

      {:error, _reason} ->
        :ok

      line ->
        trimmed = String.trim(line)

        if trimmed != "" do
          handle_line(trimmed)
        end

        loop()
    end
  end

  defp handle_line(line) do
    req = JSON.decode!(line)
    id = req["id"]
    backend = req["backend"]
    test_case = req["case"]

    reply =
      try do
        run_one(backend, test_case)
      rescue
        e ->
          %{"id" => id, "crash" => Exception.format(:error, e, __STACKTRACE__)}
      catch
        kind, reason ->
          %{"id" => id, "crash" => Exception.format(kind, reason, __STACKTRACE__)}
      else
        trace ->
          %{"id" => id, "trace" => trace}
      end

    write_line(reply)
  end

  defp run_one("elixir-memory", test_case) do
    {:ok, world} = OdgnEcs.open()
    run_and_close(world, test_case, nil)
  end

  defp run_one("elixir-sqlite", test_case) do
    {:ok, world} = OdgnEcs.open(":memory:")
    run_and_close(world, test_case, nil)
  end

  defp run_one("elixir-mnesia", test_case) do
    {:ok, world} = OdgnEcs.open(backend: OdgnEcs.Mnesia)
    world_id = OdgnEcs.world_id(world)
    run_and_close(world, test_case, world_id)
  end

  defp run_one(other, _test_case) do
    raise "Unknown backend: #{inspect(other)}"
  end

  defp run_and_close(world, test_case, mnesia_world_id) do
    try do
      OdgnEcs.ConformanceRunner.run_store_case(world, test_case, test_case)
    after
      try do
        OdgnEcs.close(world)
      rescue
        _ -> :ok
      end

      if mnesia_world_id do
        try do
          _ = OdgnEcs.Mnesia.delete_world(mnesia_world_id)
        rescue
          _ -> :ok
        end
      end
    end
  end

  defp write_line(payload) do
    IO.write(:stdio, JSON.encode!(payload) <> "\n")
  end
end

OdgnEcs.ConformanceWorker.main()
