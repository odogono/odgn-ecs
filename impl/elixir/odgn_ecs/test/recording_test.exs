defmodule OdgnEcs.RecordingTest do
  use ExUnit.Case, async: true
  alias OdgnEcs.{Column, Component, Recording}
  alias OdgnEcs.Inspect, as: Inspection

  defp setup_world(opts \\ []) do
    {:ok, world} = OdgnEcs.open(opts)

    {:ok, world} =
      OdgnEcs.define(world, %Component{
        name: "label",
        columns: [%Column{name: "v", type: :string}]
      })

    {:ok, id} = OdgnEcs.create(world)
    {world, id}
  end

  test "a Task's committed changes remain readable after World closure" do
    {world, id} = setup_world()
    {:ok, handle} = Inspection.start_recording(world, max_bytes: 10)
    :ok = Task.async(fn -> OdgnEcs.put(world, id, "label", %{"v" => "é"}) end) |> Task.await()
    assert %{bytes: 10, latest: 1} = Recording.read(handle)
    :ok = OdgnEcs.put(world, id, "label", %{"v" => "😃"})
    :ok = OdgnEcs.close(world)
    assert %{status: :detached, records: [%{omitted: [:data]}]} = Recording.read(handle, after: 1)
    assert %{records: []} = Recording.read(handle, limit: 0)
    :ok = Recording.dispose(handle)
  end

  test "a capture fault stops only the affected Recording and preserves the Host error" do
    {world, id} = setup_world()
    {:ok, a} = Inspection.start_recording(world)
    {:ok, b} = Inspection.start_recording(world)
    :ok = OdgnEcs.put(world, id, "label", %{"v" => "old"})

    # Inject an invalid budget into one session without adding a Host callback.
    state = :ets.lookup_element(a.table, :state, 2)
    :ets.insert(a.table, {:state, %{state | max_bytes: :fault}})

    system = %OdgnEcs.System{
      name: "hit",
      every: 1,
      run: fn _, _ ->
        :ok = OdgnEcs.put(world, id, "label", %{"v" => "new"})
        raise "original"
      end
    }

    assert_raise RuntimeError, "original", fn -> OdgnEcs.System.run(world, system, 10, nil) end

    assert %{
             status: :failed,
             error: :capture_failed,
             error_kind: "ArithmeticError",
             latest: 1,
             records: [%{data: %{"v" => "old"}}]
           } = Recording.read(a)

    assert %{status: :active, latest: 2, records: [%{data: %{"v" => "new"}}]} =
             Recording.read(b, after: 1)

    assert %{"v" => "new"} = OdgnEcs.get(world, id, "label")
    :ok = OdgnEcs.close(world)
  end

  test "a failed transfer leaves the recorder active and a successful retry detaches" do
    {world, id} = setup_world()
    :ok = OdgnEcs.put(world, id, "label", %{"v" => "old"})
    {:ok, snap} = OdgnEcs.snapshot(world)
    {:ok, dest} = OdgnEcs.open()
    {:ok, handle} = Inspection.start_recording(dest)
    assert {:error, _} = OdgnEcs.fork(%{snap | entities: []}, dest)
    assert %{status: :active} = Recording.read(handle)
    assert {:ok, _, _} = OdgnEcs.restore(snap, dest, writer_generation: 1)
    assert %{status: :detached, records: []} = Recording.read(handle)
    :ok = OdgnEcs.close(world)
    :ok = OdgnEcs.close(dest)
  end

  test "validate attachment limits and cursors" do
    {world, _} = setup_world()
    assert_raise ArgumentError, fn -> Inspection.start_recording(world, max_records: 0) end
    assert_raise ArgumentError, fn -> Inspection.start_recording(world, max_bytes: -1) end
    {:ok, handle} = Inspection.start_recording(world)
    assert_raise ArgumentError, fn -> Recording.read(handle, after: -1) end
    :ok = OdgnEcs.close(world)
  end

  test "rejected and unconfirmed commits cannot leak into later records" do
    attempts = :atomics.new(1, [])

    on_commit = fn finish ->
      case :atomics.add_get(attempts, 1, 1) do
        1 ->
          {:error, :rejected}

        2 ->
          :ok = finish.()
          exit(:unconfirmed)

        _ ->
          finish.()
      end
    end

    {world, id} = setup_world(backend: OdgnEcs.PortableBackend, on_commit: on_commit)
    {:ok, history} = Inspection.start_recording(world, previous: true)
    :ok = OdgnEcs.begin(world)
    :ok = OdgnEcs.put(world, id, "label", %{"v" => "one"})
    assert {:error, :rejected} = OdgnEcs.commit(world)
    :ok = OdgnEcs.rollback(world)
    :ok = OdgnEcs.begin(world)
    :ok = OdgnEcs.put(world, id, "label", %{"v" => "two"})
    assert :unconfirmed = catch_exit(OdgnEcs.commit(world))
    assert %{records: []} = Recording.read(history)
    :ok = OdgnEcs.put(world, id, "label", %{"v" => "three"})
    :ok = OdgnEcs.begin(world)
    :ok = OdgnEcs.put(world, id, "label", %{"v" => "four"})
    :ok = OdgnEcs.commit(world)

    assert %{
             status: :active,
             latest: 2,
             records: [
               %{commit: 1, data: %{"v" => "three"}, previous: %{data: %{"v" => "two"}}},
               %{commit: 2, data: %{"v" => "four"}, previous: %{data: %{"v" => "three"}}}
             ]
           } = Recording.read(history)

    :ok = OdgnEcs.close(world)
  end

  test "a failed Step and retry give the Host the same changes and time with recording enabled" do
    run = fn enabled ->
      {world, id} = setup_world()
      :ok = OdgnEcs.put(world, id, "label", %{"v" => "before"})

      {:ok, history} =
        if enabled,
          do: Inspection.start_recording(world, previous: true, systems: true),
          else: {:ok, nil}

      system = %OdgnEcs.System{
        name: "write",
        every: 1,
        run: fn _, value -> OdgnEcs.put(world, id, "label", %{"v" => value}) end
      }

      engine = OdgnEcsEngine.new(world)

      {{:error, %RuntimeError{}}, engine} =
        OdgnEcsEngine.step(
          engine,
          fn _ ->
            :ok = OdgnEcs.System.run(world, system, 1, "failed")
            raise "retry"
          end,
          at: 25
        )

      {{:ok, result}, engine} =
        OdgnEcsEngine.step(
          engine,
          fn _ ->
            OdgnEcs.System.run(world, system, 1, "ok")
          end,
          at: 25
        )

      if history do
        assert [%{data: %{"v" => "ok"}, previous: %{data: %{"v" => "before"}}}] =
                 Enum.filter(Recording.read(history).records, &(&1.type == :change))
      end

      outcome = {result, OdgnEcsEngine.world_time(engine), OdgnEcs.take_changes(world)}
      :ok = OdgnEcs.close(world)
      outcome
    end

    assert run.(true) == run.(false)
  end

  test "an idle memory commit leaves recorders active" do
    {world, id} = setup_world()
    {:ok, history} = Inspection.start_recording(world)
    :ok = OdgnEcs.commit(world)
    :ok = OdgnEcs.put(world, id, "label", %{"v" => "one"})

    assert %{status: :active, latest: 1, records: [%{commit: 1, data: %{"v" => "one"}}]} =
             Recording.read(history)

    :ok = OdgnEcs.close(world)
  end

  test "losing the outer transaction on release drops all tentative changes" do
    on_release = fn state, "inner" ->
      :ok = OdgnEcs.Memory.rollback(state)
      {:error, :lost_transaction}
    end

    {world, id} = setup_world(backend: OdgnEcs.PortableBackend, on_release: on_release)
    {:ok, history} = Inspection.start_recording(world)
    :ok = OdgnEcs.begin(world)
    :ok = OdgnEcs.put(world, id, "label", %{"v" => "one"})
    :ok = OdgnEcs.savepoint(world, "inner")
    :ok = OdgnEcs.put(world, id, "label", %{"v" => "two"})
    assert {:error, :lost_transaction} = OdgnEcs.release(world, "inner")
    :ok = OdgnEcs.put(world, id, "label", %{"v" => "three"})

    assert %{
             status: :active,
             latest: 1,
             records: [%{commit: 1, kind: :added, data: %{"v" => "three"}}]
           } = Recording.read(history)

    :ok = OdgnEcs.close(world)
  end

  test "direct Systems retain entry order and standalone writes when the outer callback fails" do
    {world, id} = setup_world()
    {:ok, history} = Inspection.start_recording(world, systems: true, max_matched_ids: 1)

    inner = %OdgnEcs.System{
      name: "inner",
      every: 1,
      run: fn _, _ ->
        OdgnEcs.put(world, id, "label", %{"v" => "new"})
      end
    }

    outer = %OdgnEcs.System{
      name: "outer",
      every: 1,
      run: fn _, _ ->
        :ok = OdgnEcs.System.run(world, inner, 99, nil)
        throw(:original)
      end
    }

    assert :original = catch_throw(OdgnEcs.System.run(world, outer, 7, nil))

    assert %{
             records: [
               %{
                 type: :system,
                 name: "outer",
                 sequence: 1,
                 transactional: false,
                 matches: [%{id: ^id}]
               },
               %{type: :system, name: "inner", sequence: 2},
               %{type: :change, data: %{"v" => "new"}},
               %{type: :outcome, execution: 2, outcome: :returned},
               %{type: :outcome, execution: 1, outcome: :threw}
             ]
           } = Recording.read(history)

    :ok = OdgnEcs.close(world)
  end

  test "scheduled Systems distinguish successful callbacks from a later Step rollback and retry" do
    {world, id} = setup_world()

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

  test "a missing savepoint does not resolve an open transaction" do
    {world, _} = setup_world(backend: OdgnEcs.Memory)
    {:ok, history} = Inspection.start_recording(world, systems: true)
    :ok = OdgnEcs.begin(world)
    system = %OdgnEcs.System{name: "tick", every: 1, run: fn _, _ -> 42 end}
    assert 42 = OdgnEcs.System.run(world, system, 1, nil)
    assert {:error, _} = OdgnEcs.release(world, "missing")
    :ok = OdgnEcs.commit(world)

    assert [%{sequence: 3, type: :transaction, execution: 1, outcome: :committed, commit: nil}] =
             Recording.read(history, after: 2).records

    :ok = OdgnEcs.close(world)
  end

  test "a match capture fault preserves the Host result and the other recorder" do
    {world, id} = setup_world()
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

  test "retrying an open commit resolves the original execution without repeating it" do
    attempts = :atomics.new(1, [])

    on_commit = fn finish ->
      if :atomics.add_get(attempts, 1, 1) == 1, do: {:error, :unconfirmed}, else: finish.()
    end

    {world, id} = setup_world(backend: OdgnEcs.PortableBackend, on_commit: on_commit)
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

    {world, id} = setup_world(backend: OdgnEcs.PortableBackend, on_commit: on_commit)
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

  test "a recorder can detach mid-callback independently of another recorder's budget" do
    {world, _} = setup_world()

    assert_raise ArgumentError, fn ->
      Inspection.start_recording(world, systems: true, max_matched_ids: -1)
    end

    assert_raise ArgumentError, fn -> Inspection.start_recording(world, max_matched_ids: 1) end

    {:ok, short} =
      Inspection.start_recording(world, systems: true, max_matched_ids: 1, max_bytes: 6)

    {:ok, early} = Inspection.start_recording(world, systems: true)
    system = %OdgnEcs.System{name: "tick", every: 1, run: fn _, _ -> Recording.detach(early) end}
    :ok = OdgnEcs.begin(world)
    :ok = OdgnEcs.System.run(world, system, 0, nil)
    :ok = OdgnEcs.rollback(world)

    assert %{
             bytes: 6,
             records: [
               %{name: "tick", omitted: [:matches]},
               %{outcome: :returned},
               %{outcome: :rolled_back}
             ]
           } = Recording.read(short)

    assert %{status: :detached, records: [%{name: "tick"}]} = Recording.read(early)
    :ok = OdgnEcs.close(world)
  end
end
