defmodule OdgnEcsEngine.ReceiptsTest do
  use ExUnit.Case, async: true

  alias OdgnEcs.{Column, Component, Error}

  @wallet %Component{
    name: "wallet",
    columns: [%Column{name: "gold", type: :int, default: 0}]
  }

  test "isolates idempotency keys between separate memory Worlds" do
    {:ok, w_a} = OdgnEcs.open()
    {:ok, w_b} = OdgnEcs.open()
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

  test "prunes by keys, before_world_time, and prune-all, and rejects invalid keys/results" do
    {:ok, world} = OdgnEcs.open()
    {:ok, world} = OdgnEcs.define(world, @wallet)
    {:ok, hero} = OdgnEcs.create(world)
    :ok = OdgnEcs.put(world, hero, "wallet", %{"gold" => 50})
    engine = OdgnEcsEngine.new(world)

    {{:ok, _}, engine} = OdgnEcsEngine.step(engine, fn _ -> 1 end, at: 100, idempotency_key: "a")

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

  test "a Step inside a Host transaction is refused and leaves it open" do
    {:ok, world} = OdgnEcs.open()
    engine = OdgnEcsEngine.new(world)
    :ok = OdgnEcs.begin(world)
    {:ok, eid} = OdgnEcs.create(world)

    error = assert_raise Error, fn -> OdgnEcsEngine.step(engine, fn _ -> flunk("ran") end) end
    assert error.kind == :invalid_transaction

    assert OdgnEcs.exists?(world, eid)
    :ok = OdgnEcs.rollback(world)
    refute OdgnEcs.exists?(world, eid)
    assert {{:ok, _}, _} = OdgnEcsEngine.step(engine, fn _ -> 1 end)
    :ok = OdgnEcs.close(world)
  end
end
