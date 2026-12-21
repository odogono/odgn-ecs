# Exercise the shared Delivery and World-time cases without installing a Script adapter.
defmodule OdgnEcsEngine.HostStepsTest do
  use ExUnit.Case, async: true

  alias OdgnEcsEngine.{Delivery, Tables, Timers}

  files =
    Enum.filter(OdgnEcs.Corpus.suite!("steps"), fn {_, _, spec} ->
      is_nil(Map.fetch!(spec, "scripts"))
    end)

  if files == [], do: raise("corpus/steps has no cases without an adapter")

  for {file, label, spec} <- files, backend <- OdgnEcs.CorpusBackends.names() do
    @external_resource file

    describe "#{backend} #{label}" do
      for c <- spec["cases"] do
        test c["name"] do
          {:ok, world} = OdgnEcs.CorpusBackends.open(unquote(backend))
          {:ok, world} = OdgnEdl.build(world, unquote(spec["edl"]))
          c = unquote(Macro.escape(c))
          Process.put(:host_steps, [])

          opts =
            [
              timers: %{"host" => fn step, timer -> Timers.remove(step.world, timer) end},
              on_step: fn result ->
                Process.put(:host_steps, Process.get(:host_steps) ++ [result])
              end
            ]
            |> then(fn o ->
              if Map.has_key?(c, "world_time"),
                do: Keyword.put(o, :world_time, c["world_time"]),
                else: o
            end)

          if c["expect_init_error"] == "argument_error" do
            assert_raise ArgumentError, fn -> OdgnEcsEngine.new(world, opts) end
            assert Tables.world_time(world) == 0
          else
            Enum.reduce(c["steps"], OdgnEcsEngine.new(world, opts), &run_step/2)
          end

          OdgnEcs.close(world)
        end
      end
    end
  end

  defp take_steps do
    steps = Process.get(:host_steps, [])
    Process.put(:host_steps, [])
    steps
  end

  defp run_step(%{"step" => %{"deliver" => deliveries}, "expect" => expected} = s, engine) do
    input =
      for d <- deliveries do
        eid = OdgnEdl.entity_named(engine.world, d["to"])
        assert is_integer(eid)
        %Delivery{to: eid, message: d["message"]}
      end

    step_opts = if Map.has_key?(s, "at"), do: [at: s["at"]], else: []

    if expected["argument_error"] do
      assert_raise ArgumentError, fn ->
        OdgnEcsEngine.step(engine, input, step_opts)
      end

      assert take_steps() == []

      if Map.has_key?(expected, "world_time"),
        do: assert(OdgnEcsEngine.world_time(engine) == expected["world_time"])

      if Map.has_key?(expected, "stored_world_time"),
        do: assert(Tables.world_time(engine.world) == expected["stored_world_time"])

      engine
    else
      {result, engine} = OdgnEcsEngine.step(engine, input, step_opts)
      _ = take_steps()

      case result do
        {:error, %ArgumentError{message: "Delivery requires an adapter"}} ->
          assert expected["error"] == true

        {:ok, out} ->
          actual = %{
            "changes" => out.changes,
            "world_time" => out.world_time,
            "stored_world_time" => Tables.world_time(engine.world),
            "next_deadline" => OdgnEcsEngine.next_deadline(engine)
          }

          assert Map.take(actual, Map.keys(expected)) == expected
      end

      engine
    end
  end

  defp run_step(%{"schedule_timer" => t, "expect" => expected}, engine) do
    owner = OdgnEdl.entity_named(engine.world, t["owner"])
    assert is_integer(owner)

    timer = %{
      owner: owner,
      script: t["script"],
      name: t["name"],
      at: t["at"],
      message: t["message"]
    }

    if expected["argument_error"] do
      assert_raise ArgumentError, fn -> Timers.schedule(engine.world, timer) end
    else
      :ok = Timers.schedule(engine.world, timer)
    end

    if Map.has_key?(expected, "next_deadline") do
      assert OdgnEcsEngine.next_deadline(engine) == expected["next_deadline"]
    end

    engine
  end

  defp run_step(%{"advance" => ms, "expect" => %{"argument_error" => true} = expected}, engine) do
    assert_raise ArgumentError, fn -> OdgnEcsEngine.advance(engine, ms) end
    assert take_steps() == []

    if Map.has_key?(expected, "world_time"),
      do: assert(OdgnEcsEngine.world_time(engine) == expected["world_time"])

    if Map.has_key?(expected, "stored_world_time"),
      do: assert(Tables.world_time(engine.world) == expected["stored_world_time"])

    engine
  end

  defp run_step(%{"advance" => ms, "expect" => expected} = s, engine) when is_list(expected) do
    engine = OdgnEcsEngine.advance(engine, ms)
    ran = take_steps()
    assert length(ran) == length(expected)

    for {{:ok, out}, exp} <- Enum.zip(ran, expected) do
      actual = %{"changes" => out.changes, "world_time" => out.world_time}
      assert Map.take(actual, Map.keys(exp)) == exp
    end

    if Map.has_key?(s, "world_time"),
      do: assert(OdgnEcsEngine.world_time(engine) == s["world_time"])

    if Map.has_key?(s, "stored_world_time"),
      do: assert(Tables.world_time(engine.world) == s["stored_world_time"])

    if Map.has_key?(s, "next_deadline"),
      do: assert(OdgnEcsEngine.next_deadline(engine) == s["next_deadline"])

    engine
  end
end
