Code.require_file("support/transfer_cases.exs", __DIR__)

defmodule OdgnEcs.TransferTest do
  use ExUnit.Case, async: true

  alias OdgnEcs.{Column, Component, Error}

  test "restore limits deduplication to receipts in saved state and fork clears receipts" do
    wallet = %Component{name: "wallet", columns: [%Column{name: "gold", type: :int, default: 0}]}
    {:ok, source} = OdgnEcs.open()
    {:ok, source} = OdgnEcs.define(source, wallet)
    {:ok, hero} = OdgnEcs.create(source)
    :ok = OdgnEcs.put(source, hero, "wallet", %{"gold" => 100})

    engine = OdgnEcsEngine.new(source)

    {{:ok, _}, engine} =
      OdgnEcsEngine.step(
        engine,
        fn step ->
          :ok = OdgnEcs.put(step.world, hero, "wallet", %{"gold" => 80})
          :ok
        end,
        at: 100,
        idempotency_key: "k-before",
        receipt_result: "before"
      )

    {:ok, backup} = OdgnEcs.snapshot(engine.world)

    {{:ok, _}, _engine} =
      OdgnEcsEngine.step(
        engine,
        fn step ->
          :ok = OdgnEcs.put(step.world, hero, "wallet", %{"gold" => 50})
          :ok
        end,
        at: 200,
        idempotency_key: "k-after",
        receipt_result: "after"
      )

    {:ok, restored, _} = OdgnEcs.restore(backup, nil, writer_generation: 2)
    eng_r = OdgnEcsEngine.new(restored)

    {{:ok, out}, eng_r} =
      OdgnEcsEngine.step(eng_r, fn _ -> raise "must not re-run" end, idempotency_key: "k-before")

    assert out.deduplicated == true

    {{:ok, out2}, _} =
      OdgnEcsEngine.step(eng_r, fn _ -> :ran end, at: 300, idempotency_key: "k-after")

    assert out2.deduplicated == false

    {:ok, forked} = OdgnEcs.fork(backup)
    eng_f = OdgnEcsEngine.new(forked)

    {{:ok, out_f}, _} =
      OdgnEcsEngine.step(eng_f, fn _ -> :ran end, at: 300, idempotency_key: "k-before")

    assert out_f.deduplicated == false

    OdgnEcs.close(source)
    OdgnEcs.close(restored)
    OdgnEcs.close(forked)
  end

  test "validates snapshot engine records before writing to destination" do
    {:ok, source} = OdgnEcs.open()
    {:ok, snap} = OdgnEcs.snapshot(source)

    bad_snap = %{
      snap
      | engine: %{snap.engine | receipts: [%{key: "", world_time: 0, has_result: false}]}
    }

    assert {:error, %Error{kind: :invalid_value}} =
             OdgnEcs.restore(bad_snap, nil, writer_generation: 2)

    over_wt = %{snap | engine: %{snap.engine | world_time: 8_060_514_454_741}}

    assert {:error, %Error{kind: :invalid_value}} =
             OdgnEcs.restore(over_wt, nil, writer_generation: 2)

    over_timer = %{
      snap
      | engine: %{
          snap.engine
          | timers: [
              %{
                "id" => 1,
                "owner" => 1,
                "script" => "host",
                "name" => "late",
                "at" => 9_007_199_254_740_001,
                "message" => "ring",
                "args" => "[]"
              }
            ]
        }
    }

    assert {:error, %Error{kind: :invalid_value}} =
             OdgnEcs.restore(over_timer, nil, writer_generation: 2)

    OdgnEcs.close(source)
  end

  test "failed restore rolls back destination World ID and leaves destination empty" do
    {:ok, source} = OdgnEcs.open()

    {:ok, source} =
      OdgnEcs.define(source, %Component{
        name: "tag",
        columns: [%Column{name: "label", type: :string}]
      })

    {:ok, eid} = OdgnEcs.create(source)
    :ok = OdgnEcs.put(source, eid, "tag", %{"label" => "ok"})
    {:ok, snap} = OdgnEcs.snapshot(source)
    bad_snap = %{snap | data: %{"tag" => [{eid, %{"label" => 123}}]}}

    {:ok, dest} = OdgnEcs.open()
    dest_id_before = OdgnEcs.world_id(dest)

    assert {:error, %Error{kind: :invalid_value}} =
             OdgnEcs.restore(bad_snap, dest, writer_generation: 2)

    assert OdgnEcs.world_id(dest) == dest_id_before
    assert OdgnEcs.entities(dest) == []

    OdgnEcs.close(source)
    OdgnEcs.close(dest)
  end
end
