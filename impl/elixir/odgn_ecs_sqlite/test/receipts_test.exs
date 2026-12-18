defmodule OdgnEcsEngine.ReceiptsTest do
  use ExUnit.Case, async: true

  alias OdgnEcs.{Column, Component, Error}

  @wallet %Component{
    name: "wallet",
    columns: [%Column{name: "gold", type: :int, default: 0}]
  }

  @tag :tmp_dir
  test "lost acknowledgement: crash after commit deduplicates retry after reopen without re-running or notifying",
       %{tmp_dir: dir} do
    path = Path.join(dir, "world.db")

    runs = :atomics.new(1, [])

    {pid, ref} =
      spawn_monitor(fn ->
        {:ok, w1} = OdgnEcs.open(path)
        {:ok, w1} = OdgnEcs.define(w1, @wallet)
        {:ok, hero} = OdgnEcs.create(w1)
        :ok = OdgnEcs.put(w1, hero, "wallet", %{"gold" => 100})
        e1 = OdgnEcsEngine.new(w1, world_time: 0, fault: :after_commit)

        OdgnEcsEngine.step(
          e1,
          fn step ->
            :atomics.add(runs, 1, 1)
            cur = OdgnEcs.get(step.world, hero, "wallet")["gold"]
            :ok = OdgnEcs.put(step.world, hero, "wallet", %{"gold" => cur - 40})
            cur - 40
          end,
          at: 1200,
          idempotency_key: "buy-sword-1",
          receipt_result: fn rem -> %{"paid" => 40, "remaining" => rem} end
        )
      end)

    # The worker opens a file, creates the schema and commits before crashing.
    assert_receive {:DOWN, ^ref, :process, ^pid, :killed}, 5_000
    assert :atomics.get(runs, 1) == 1

    # Reopen the SQLite World and retry with the same Idempotency key
    {:ok, w2} = OdgnEcs.open(path)
    {:ok, w2} = OdgnEcs.define(w2, @wallet)
    [hero] = OdgnEcs.entities(w2)
    test_pid = self()
    output_calls = :atomics.new(1, [])

    e2 =
      OdgnEcsEngine.new(w2,
        output: fn ->
          :atomics.add(output_calls, 1, 1)
          ["should-not-run"]
        end,
        on_step: &send(test_pid, {:step, &1})
      )

    {{:ok, out}, e2} =
      OdgnEcsEngine.step(
        e2,
        fn step ->
          :atomics.add(runs, 1, 1)
          cur = OdgnEcs.get(step.world, hero, "wallet")["gold"]
          :ok = OdgnEcs.put(step.world, hero, "wallet", %{"gold" => cur - 40})
          cur - 40
        end,
        at: 5000,
        idempotency_key: "buy-sword-1",
        receipt_result: %{"paid" => 999}
      )

    assert out.deduplicated == true

    assert out.receipt == %{
             key: "buy-sword-1",
             world_time: 1200,
             has_result: true,
             result: %{"paid" => 40, "remaining" => 60}
           }

    assert out.result == %{"paid" => 40, "remaining" => 60}
    assert out.output == nil
    assert out.changes == []
    assert out.world_time == 1200
    assert :atomics.get(runs, 1) == 1
    assert :atomics.get(output_calls, 1) == 0
    refute_received {:step, _}
    assert OdgnEcsEngine.world_time(e2) == 1200
    assert OdgnEcs.get(w2, hero, "wallet") == %{"gold" => 60}
    :ok = OdgnEcs.close(w2)
  end

  test "isolates idempotency keys between separate Worlds on both memory and SQLite" do
    for open <- [fn -> OdgnEcs.open() end, fn -> OdgnEcs.open(":memory:") end] do
      {:ok, w_a} = open.()
      {:ok, w_b} = open.()
      e_a = OdgnEcsEngine.new(w_a)
      e_b = OdgnEcsEngine.new(w_b)

      {{:ok, out_a}, _} =
        OdgnEcsEngine.step(e_a, fn _ -> "from-A" end,
          at: 100,
          idempotency_key: "shared-key",
          receipt_result: "A"
        )

      {{:ok, out_b}, _} =
        OdgnEcsEngine.step(e_b, fn _ -> "from-B" end,
          at: 200,
          idempotency_key: "shared-key",
          receipt_result: "B"
        )

      assert out_a.deduplicated == false
      assert out_a.receipt.result == "A"
      assert out_b.deduplicated == false
      assert out_b.receipt.result == "B"
      assert {:ok, %{world_time: 100}} = OdgnEcsEngine.get_receipt(w_a, "shared-key")
      assert {:ok, %{world_time: 200}} = OdgnEcsEngine.get_receipt(w_b, "shared-key")

      :ok = OdgnEcs.close(w_a)
      :ok = OdgnEcs.close(w_b)
    end
  end

  test "prunes by keys, before_world_time, and prune-all, and rejects invalid keys/results" do
    for open <- [fn -> OdgnEcs.open() end, fn -> OdgnEcs.open(":memory:") end] do
      {:ok, world} = open.()
      {:ok, world} = OdgnEcs.define(world, @wallet)
      {:ok, hero} = OdgnEcs.create(world)
      :ok = OdgnEcs.put(world, hero, "wallet", %{"gold" => 50})
      engine = OdgnEcsEngine.new(world)

      {{:ok, _}, engine} =
        OdgnEcsEngine.step(engine, fn _ -> 1 end, at: 100, idempotency_key: "a")

      {{:ok, _}, engine} =
        OdgnEcsEngine.step(engine, fn _ -> 2 end,
          at: 200,
          idempotency_key: "b",
          receipt_result: nil
        )

      {{:ok, _}, engine} =
        OdgnEcsEngine.step(engine, fn _ -> 3 end,
          at: 300,
          idempotency_key: "c",
          receipt_result: %{"ok" => true}
        )

      assert OdgnEcsEngine.list_receipts(world) == [
               %{key: "a", world_time: 100, has_result: false},
               %{key: "b", world_time: 200, has_result: true, result: nil},
               %{key: "c", world_time: 300, has_result: true, result: %{"ok" => true}}
             ]

      assert {:ok, 1} = OdgnEcsEngine.prune_receipts(world, before_world_time: 200)
      assert :not_found = OdgnEcsEngine.get_receipt(world, "a")

      assert {:ok, %{key: "b", world_time: 200, has_result: true, result: nil}} =
               OdgnEcsEngine.get_receipt(world, "b")

      assert {:ok, 1} = OdgnEcsEngine.prune_receipts(world, keys: ["c"])
      assert Enum.map(OdgnEcsEngine.list_receipts(world), & &1.key) == ["b"]

      assert {:ok, 1} = OdgnEcsEngine.prune_receipts(world)
      assert OdgnEcsEngine.list_receipts(world) == []

      # Invalid idempotency_key fails with :invalid_value and leaves no receipt
      {{:error, %Error{kind: :invalid_value}}, engine} =
        OdgnEcsEngine.step(
          engine,
          fn s -> :ok = OdgnEcs.put(s.world, hero, "wallet", %{"gold" => 0}) end,
          idempotency_key: ""
        )

      assert OdgnEcs.get(world, hero, "wallet") == %{"gold" => 50}

      {{:error, %Error{kind: :invalid_value}}, engine} =
        OdgnEcsEngine.step(engine, fn _ -> 1 end, idempotency_key: <<0xFF>>)

      # Non-JSON / non-UTF-8 receipt_result rolls back the Step and leaves no receipt
      {{:error, %Error{kind: :invalid_value}}, _engine} =
        OdgnEcsEngine.step(
          engine,
          fn s -> :ok = OdgnEcs.put(s.world, hero, "wallet", %{"gold" => 0}) end,
          idempotency_key: "bad-res",
          receipt_result: {:tuple, 1}
        )

      assert OdgnEcs.get(world, hero, "wallet") == %{"gold" => 50}
      assert :not_found = OdgnEcsEngine.get_receipt(world, "bad-res")

      :ok = OdgnEcs.close(world)
    end
  end
end
