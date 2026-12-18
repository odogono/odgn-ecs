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
        if enabled, do: Inspection.start_recording(world, previous: true), else: {:ok, nil}

      engine = OdgnEcsEngine.new(world)

      {{:error, %RuntimeError{}}, engine} =
        OdgnEcsEngine.step(
          engine,
          fn _ ->
            :ok = OdgnEcs.put(world, id, "label", %{"v" => "failed"})
            raise "retry"
          end,
          at: 25
        )

      {{:ok, result}, engine} =
        OdgnEcsEngine.step(
          engine,
          fn _ ->
            OdgnEcs.put(world, id, "label", %{"v" => "ok"})
          end,
          at: 25
        )

      if history do
        assert %{records: [%{data: %{"v" => "ok"}, previous: %{data: %{"v" => "before"}}}]} =
                 Recording.read(history)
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
end
