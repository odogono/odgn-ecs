defmodule OdgnEcs.InspectTest do
  use ExUnit.Case, async: true
  alias OdgnEcs.Inspect, as: Inspection

  for backend <- OdgnEcs.CorpusBackends.names() do
    test "engine and direct System time sources on #{backend}" do
      OdgnEcs.Corpus.with_world(unquote(backend), fn world ->
        pulse = %OdgnEcs.System{name: "pulse", every: 10, run: fn _, _ -> :ok end}
        direct = %{pulse | name: "direct"}
        engine = OdgnEcsEngine.new(world, systems: [pulse]) |> OdgnEcsEngine.advance(42)
        :ok = OdgnEcs.System.run(world, direct, 3, nil)

        assert {:ok, %{engine_world_time_ms: 42}} = Inspection.clocks(world)

        assert {:ok, [%{time_source: :engine, recorded_at: 42, next_due: 52}]} =
                 Inspection.schedules(world, [pulse], :engine)

        assert {:ok, [%{time_source: :caller, recorded_at: 3, next_due: 13}]} =
                 Inspection.schedules(world, [direct], :caller)

        assert OdgnEcsEngine.next_deadline(engine) == 52
      end)
    end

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
            assert {:error, :busy} = Inspection.start_recording(world)
            assert {:error, :busy} = Inspection.changes(world)
            assert {:error, :busy} = Inspection.clocks(world)
            assert {:error, :busy} = Inspection.schedules(world, [inner], :caller)
            raise "failed"
          end
      }

      assert_raise RuntimeError, "failed", fn -> OdgnEcs.System.run(world, outer, 1, nil) end
      assert {:ok, []} = check.()
      engine = OdgnEcsEngine.new(world, on_step: fn _ -> assert {:error, :busy} = check.() end)

      assert {{:ok, _}, _} =
               OdgnEcsEngine.step(engine, fn _ ->
                 assert {:error, :busy} = Inspection.start_recording(world)
                 assert {:error, :busy} = check.()
               end)

      assert {:ok, []} = check.()
      assert_raise ArgumentError, fn -> Inspection.changes(world, limit: -1) end
      assert_raise ArgumentError, fn -> Inspection.schedules(world, [], :caller, offset: -1) end
      assert_raise ArgumentError, fn -> Inspection.schedules(world, [], :frame) end
      assert_raise ArgumentError, fn -> Inspection.entities(world, offset: -1) end
      assert_raise ArgumentError, fn -> Inspection.definitions(world, limit: 1.5) end
      assert_raise ArgumentError, fn -> Inspection.references(world, 1, :incoming, limit: -1) end
      assert_raise ArgumentError, fn -> Inspection.references(world, 0, :outgoing) end
      assert_raise ArgumentError, fn -> Inspection.references(world, 1, :both) end
    end)
  end

  test "a killed System Task leaves no busy guard behind" do
    OdgnEcs.Corpus.with_world("memory", fn world ->
      host = self()

      system = %OdgnEcs.System{
        name: "wait",
        every: 1,
        run: fn _, _ ->
          send(host, :running)
          Process.sleep(:infinity)
        end
      }

      task = Task.async(fn -> OdgnEcs.System.run(world, system, 1, nil) end)
      assert_receive :running, 1_000
      assert {:error, :busy} = Inspection.entities(world)
      Task.shutdown(task, :brutal_kill)
      assert {:ok, []} = Inspection.entities(world)
    end)
  end

  test "a killed Step stays busy only until its open transaction ends" do
    OdgnEcs.Corpus.with_world("memory", fn world ->
      host = self()

      task =
        Task.async(fn ->
          engine = OdgnEcsEngine.new(world)

          OdgnEcsEngine.step(engine, fn _ ->
            send(host, :in_step)
            Process.sleep(:infinity)
          end)
        end)

      assert_receive :in_step, 1_000
      Task.shutdown(task, :brutal_kill)
      assert {:error, :busy} = Inspection.entities(world)
      :ok = OdgnEcs.rollback(world)
      assert {:ok, []} = Inspection.entities(world)
    end)
  end
end
