defmodule OdgnEcs.InspectTest do
  use ExUnit.Case, async: true
  alias OdgnEcs.Inspect, as: Inspection

  for backend <- OdgnEcs.CorpusBackends.names() do
    test "inspection follows live EDL identity and rollback on #{backend}" do
      OdgnEcs.Corpus.with_world(unquote(backend), fn world ->
        {:ok, world, _} = OdgnEdl.load(world, "atom door {}\nentity gate: door {}")
        id = OdgnEdl.entity_named(world, "gate")

        assert {:ok, %{definition_name: "gate", lineage: ["door"], lifetime: first}} =
                 Inspection.entity(world, id)

        assert {:ok, [%{id: ^id, lifetime: ^first}]} = Inspection.entities(world, eids: [id])
        :ok = OdgnEcs.begin(world)
        :ok = OdgnEcs.delete(world, id)
        :ok = OdgnEcs.restore_entity(world, id)
        :ok = OdgnEcs.rollback(world)
        assert {:ok, %{lifetime: ^first, definition_name: "gate"}} = Inspection.entity(world, id)
        :ok = OdgnEcs.begin(world)
        :ok = OdgnEcs.delete(world, id)
        :ok = OdgnEcs.restore_entity(world, id)
        :ok = OdgnEcs.commit(world)

        assert {:ok, %{lifetime: next, definition_name: nil, lineage: []}} =
                 Inspection.entity(world, id)

        refute first == next
      end)
    end
  end

  test "direct Systems and Step hooks stay busy across Tasks and release on errors" do
    OdgnEcs.Corpus.with_world("memory", fn world ->
      check = fn -> Task.async(fn -> Inspection.entities(world) end) |> Task.await() end
      inner = %OdgnEcs.System{name: "inner", every: 1, run: fn _, _ -> check.() end}

      outer = %{
        inner
        | name: "outer",
          run: fn _, _ ->
            assert {:error, :busy} = OdgnEcs.System.run(world, inner, 1, nil)
            assert {:error, :busy} = check.()
            raise "failed"
          end
      }

      assert_raise RuntimeError, "failed", fn -> OdgnEcs.System.run(world, outer, 1, nil) end
      assert {:ok, []} = check.()
      engine = OdgnEcsEngine.new(world, on_step: fn _ -> assert {:error, :busy} = check.() end)

      assert {{:ok, _}, _} =
               OdgnEcsEngine.step(engine, fn _ -> assert {:error, :busy} = check.() end)

      assert {:ok, []} = check.()
      assert_raise ArgumentError, fn -> Inspection.entities(world, offset: -1) end
      assert_raise ArgumentError, fn -> Inspection.definitions(world, limit: 1.5) end
    end)
  end
end
