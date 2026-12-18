defmodule OdgnEcs.SystemRecordingTest do
  use ExUnit.Case, async: true
  alias OdgnEcs.{Column, Component, CorpusBackends, Recording}
  alias OdgnEcs.Inspect, as: Inspection

  defp setup_world({:ok, world}) do
    {:ok, world} =
      OdgnEcs.define(world, %Component{
        name: "label",
        columns: [%Column{name: "v", type: :string}]
      })

    {:ok, id} = OdgnEcs.create(world)
    {world, id}
  end

  for backend <- CorpusBackends.names() do
    describe "#{backend} System recording" do
      test "scheduled Systems distinguish successful callbacks from a later Step rollback and retry" do
        {world, id} = setup_world(CorpusBackends.open(unquote(backend)))

        system = %OdgnEcs.System{
          name: "tick",
          every: 5,
          run: fn _, _ ->
            OdgnEcs.put(world, id, "label", %{"v" => "new"})
          end
        }

        :ok = OdgnEcs.System.arm(world, [system], 0)
        calls = :atomics.new(1, [])
        output = fn -> if :atomics.add_get(calls, 1, 1) == 1, do: raise("later failure") end
        engine = OdgnEcsEngine.new(world, systems: [system], output: output)
        {:ok, history} = Inspection.start_recording(world, systems: true)
        engine = OdgnEcsEngine.advance(engine, 5)
        assert is_nil(OdgnEcs.get(world, id, "label"))
        OdgnEcsEngine.advance(engine, 5)

        assert %{
                 records: [
                   %{
                     type: :system,
                     sequence: 1,
                     time_source: :engine,
                     at: 5,
                     context: %{type: :step, attempt: 1, at: 5}
                   },
                   %{type: :outcome, execution: 1, outcome: :returned},
                   %{type: :transaction, execution: 1, outcome: :rolled_back, commit: nil},
                   %{
                     type: :system,
                     sequence: 4,
                     time_source: :engine,
                     context: %{type: :step, attempt: 2, at: 5}
                   },
                   %{type: :outcome, execution: 4, outcome: :returned},
                   %{type: :change, commit: 1},
                   %{type: :transaction, execution: 4, outcome: :committed, commit: 1}
                 ]
               } = Recording.read(history)

        :ok = OdgnEcs.close(world)
      end

      test "a match capture fault preserves the Host result and the other recorder" do
        {world, id} = setup_world(CorpusBackends.open(unquote(backend)))
        {:ok, broken} = Inspection.start_recording(world, systems: true, max_matched_ids: 1)
        {:ok, healthy} = Inspection.start_recording(world, systems: true, max_matched_ids: 1)
        :ok = OdgnEcs.put(world, id, "label", %{"v" => "old"})
        state = :ets.lookup_element(broken.table, :state, 2)
        :ets.insert(broken.table, {:state, %{state | max_matched_ids: :fault}})
        system = %OdgnEcs.System{name: "tick", every: 1, run: fn _, _ -> 42 end}
        assert 42 = OdgnEcs.System.run(world, system, 1, nil)

        assert %{status: :failed, error: :capture_failed, latest: 1, records: [%{type: :change}]} =
                 Recording.read(broken)

        assert %{
                 status: :active,
                 latest: 3,
                 records: [%{type: :system, matches: [%{id: ^id}]}, %{outcome: :returned}]
               } =
                 Recording.read(healthy, after: 1)

        :ok = OdgnEcs.close(world)
      end
    end
  end

  # Both projects wrap their own backend to inject commit failures.
  test "retrying an open commit resolves the original execution without repeating it" do
    attempts = :atomics.new(1, [])

    on_commit = fn finish ->
      if :atomics.add_get(attempts, 1, 1) == 1, do: {:error, :unconfirmed}, else: finish.()
    end

    {world, id} = setup_world(CorpusBackends.open_portable(on_commit: on_commit))
    {:ok, history} = Inspection.start_recording(world, systems: true)

    system = %OdgnEcs.System{
      name: "hit",
      every: 1,
      run: fn _, _ -> OdgnEcs.put(world, id, "label", %{"v" => "new"}) end
    }

    :ok = OdgnEcs.begin(world)
    :ok = OdgnEcs.System.run(world, system, 1, nil)
    assert {:error, :unconfirmed} = OdgnEcs.commit(world)
    assert Recording.read(history).latest == 3
    :ok = OdgnEcs.commit(world)

    assert [
             %{type: :transaction, execution: 1, outcome: :unknown, commit: nil},
             %{type: :change, commit: 1, data: %{"v" => "new"}},
             %{type: :transaction, execution: 1, outcome: :committed, commit: 1}
           ] = Recording.read(history, after: 2).records

    :ok = OdgnEcs.close(world)
  end

  test "a direct System inside a Step uses caller time and preserves an unknown commit" do
    on_commit = fn finish ->
      :ok = finish.()
      exit(:lost)
    end

    {world, id} = setup_world(CorpusBackends.open_portable(on_commit: on_commit))
    {:ok, history} = Inspection.start_recording(world, systems: true)
    engine = OdgnEcsEngine.new(world)

    system = %OdgnEcs.System{
      name: "hit",
      every: 5,
      run: fn _, _ ->
        OdgnEcs.put(world, id, "label", %{"v" => "new"})
      end
    }

    assert :lost =
             catch_exit(
               OdgnEcsEngine.step(engine, fn _ -> OdgnEcs.System.run(world, system, 123, nil) end,
                 at: 25
               )
             )

    assert %{
             records: [
               %{
                 type: :system,
                 time_source: :caller,
                 at: 123,
                 context: %{type: :step, attempt: 1, at: 25}
               },
               %{type: :outcome, execution: 1, outcome: :returned},
               %{type: :transaction, execution: 1, outcome: :unknown, commit: nil}
             ]
           } = Recording.read(history)

    :ok = OdgnEcs.close(world)
  end
end
