# Exercise the shared Delivery cases without installing a Script adapter.
defmodule OdgnEcsEngine.HostStepsTest do
  use ExUnit.Case, async: true

  alias OdgnEcsEngine.Delivery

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
          steps = unquote(Macro.escape(c["steps"]))
          Enum.reduce(steps, OdgnEcsEngine.new(world), &run_step/2)
          OdgnEcs.close(world)
        end
      end
    end
  end

  defp run_step(%{"step" => %{"deliver" => deliveries}, "expect" => expected} = s, engine) do
    input =
      for d <- deliveries do
        eid = OdgnEdl.entity_named(engine.world, d["to"])
        assert is_integer(eid)
        %Delivery{to: eid, message: d["message"]}
      end

    {result, engine} = OdgnEcsEngine.step(engine, input, at: s["at"])

    case result do
      {:error, %ArgumentError{message: "Delivery requires an adapter"}} ->
        assert expected["error"] == true

      {:ok, out} ->
        actual = %{
          "changes" => out.changes,
          "world_time" => out.world_time,
          "next_deadline" => OdgnEcsEngine.next_deadline(engine)
        }

        assert Map.take(actual, Map.keys(expected)) == expected
    end

    engine
  end
end
