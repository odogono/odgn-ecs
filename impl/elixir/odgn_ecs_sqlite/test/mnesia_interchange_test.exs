Code.require_file("../../odgn_ecs/test/support/mnesia_env.exs", __DIR__)

defmodule OdgnEcsSQLite.MnesiaInterchangeTest do
  use ExUnit.Case, async: false
  @compile {:no_warn_undefined, :mnesia}

  alias OdgnEcs.{Column, Component, Mnesia, SQL, SQLite, System}

  setup_all do
    OdgnEcs.MnesiaTestEnv.setup!("odgn_ecs_sqlite_mnesia")
    on_exit(fn -> OdgnEcs.MnesiaTestEnv.cleanup!() end)
    :ok
  end

  @pos %Component{
    name: "pos",
    columns: [
      %Column{name: "x", type: :int, default: 0},
      %Column{name: "y", type: :int, default: 0}
    ]
  }

  @link %Component{
    name: "link",
    columns: [%Column{name: "target", type: :eid, on_delete: :nullify}]
  }

  @tag :tmp_dir
  test "lossless Restore and Fork interchange between SQLite World files and disk-backed Mnesia",
       %{
         tmp_dir: dir
       } do
    src_path = Path.join(dir, "source.db")
    dst_path = Path.join(dir, "restored.db")
    fork_path = Path.join(dir, "forked.db")

    # 1. Build a rich World on SQLite (with custom Host SQL table, sparse IDs, EDL, timers, Host data, receipts, waiting)
    {:ok, sq} = OdgnEcs.open(src_path)
    orig_id = OdgnEcs.world_id(sq)
    {:ok, sq} = OdgnEcs.define(sq, @pos)
    {:ok, sq} = OdgnEcs.define(sq, @link)

    {:ok, sq} =
      OdgnEdl.build(sq, """
      atom room { pos { x: 1 y: 2 } }
      entity hall: room {}
      entity annex: room {}
      """)

    hall = OdgnEdl.entity_named(sq, "hall")
    annex = OdgnEdl.entity_named(sq, "annex")
    :ok = OdgnEcs.put(sq, hall, "link", %{"target" => annex})
    {:ok, extra} = OdgnEcs.create(sq)
    :ok = OdgnEcs.put(sq, extra, "pos", %{"x" => 9, "y" => 9})
    :ok = OdgnEcs.delete(sq, annex)

    :ok = OdgnEcs.define_collection(sq, "notes", :string)
    :ok = OdgnEcs.host_put(sq, "notes", "a", %{"text" => "hello"})
    :ok = OdgnEcs.host_put(sq, "notes", "empty", nil)

    # Add a custom SQL table to verify explicit mapping into Mnesia
    conn = SQLite.conn!(sq)

    :ok =
      SQL.exec(conn, "CREATE TABLE host_ledger (id INTEGER PRIMARY KEY, amount INTEGER NOT NULL)")

    :ok = SQL.exec(conn, "INSERT INTO host_ledger (id, amount) VALUES (1, 250)")

    sys = %System{name: "tick", every: 100, query: [with: ["pos"]], run: fn _, _ -> :ok end}
    :ok = System.arm(sq, [sys], 75)

    eng = OdgnEcsEngine.new(sq)

    {{:ok, _}, _eng} =
      OdgnEcsEngine.step(
        eng,
        fn step ->
          :ok =
            OdgnEcsEngine.Timers.schedule(step.world, %{
              owner: hall,
              script: "host_tick",
              name: "alarm",
              at: 500_000,
              message: "ring",
              args: "[42]"
            })

          {:ok, _} = step.world.backend.engine_insert_waiting(step.world.state, hall, "look")
          :ok
        end,
        at: 300,
        idempotency_key: "sq-step-1",
        receipt_result: "committed"
      )

    {:ok, snap} =
      OdgnEcs.snapshot(sq,
        custom_tables: %{
          "host_ledger" => %{
            collection: "ledger",
            key_type: :int,
            key: & &1["id"],
            value: & &1["amount"]
          }
        }
      )

    :ok = OdgnEcs.close(sq)

    # 2. Restore SQLite snapshot into disk-backed Mnesia and restart Mnesia
    {:ok, mn_empty} = OdgnEcs.open(backend: Mnesia)

    {:ok, mn, %{writer_generation: 2}} =
      OdgnEcs.restore(snap, mn_empty, writer_generation: 2)

    assert OdgnEcs.world_id(mn) == orig_id
    assert Mnesia.writer_generation(mn) == 2
    :ok = OdgnEcs.close(mn)

    :stopped = :mnesia.stop()
    :ok = :mnesia.start()
    :ok = :mnesia.wait_for_tables([:odgn_ecs_mnesia], 5_000)

    {:ok, mn2} = OdgnEcs.open(backend: Mnesia, world_id: orig_id)
    assert Mnesia.writer_generation(mn2) == 3
    assert OdgnEcs.entities(mn2) == [hall, extra]
    assert OdgnEcs.get(mn2, hall, "link") == %{"target" => nil}
    assert OdgnEcs.host_get(mn2, "notes", "a") == {:ok, %{"text" => "hello"}}
    assert OdgnEcs.host_get(mn2, "notes", "empty") == {:ok, nil}
    assert OdgnEcs.host_get(mn2, "ledger", 1) == {:ok, 250}
    assert OdgnEcs.system_runs(mn2) == %{"tick" => 75}
    assert OdgnEcsEngine.Tables.world_time(mn2) == 300
    assert {:ok, %{result: "committed"}} = OdgnEcsEngine.get_receipt(mn2, "sq-step-1")

    # 3. Snapshot Mnesia and transfer back to SQLite via Restore and Fork
    {:ok, mn_snap} = OdgnEcs.snapshot(mn2)
    :ok = OdgnEcs.close(mn2)
    :ok = Mnesia.delete_world(orig_id)

    {:ok, sq_dst} = OdgnEcs.open(dst_path)

    {:ok, sq_restored, %{writer_generation: 4}} =
      OdgnEcs.restore(mn_snap, sq_dst, writer_generation: 4)

    assert OdgnEcs.world_id(sq_restored) == orig_id
    assert OdgnEcs.entities(sq_restored) == [hall, extra]
    assert OdgnEcs.host_get(sq_restored, "ledger", 1) == {:ok, 250}
    assert OdgnEcs.host_get(sq_restored, "notes", "empty") == {:ok, nil}
    assert OdgnEcsEngine.Tables.take_waiting(sq_restored) == [%{actor: hall, input: "look"}]
    assert {:ok, %{result: "committed"}} = OdgnEcsEngine.get_receipt(sq_restored, "sq-step-1")
    :ok = OdgnEcs.close(sq_restored)

    {:ok, sq_fork_dst} = OdgnEcs.open(fork_path)

    {:ok, sq_forked} =
      OdgnEcs.fork(mn_snap, sq_fork_dst, transform_host_collections: %{"ledger" => :clear})

    refute OdgnEcs.world_id(sq_forked) == orig_id
    assert OdgnEcs.entities(sq_forked) == [hall, extra]
    assert OdgnEcs.host_count(sq_forked, "ledger") == {:ok, 0}
    assert OdgnEcsEngine.Tables.take_waiting(sq_forked) == []
    assert OdgnEcsEngine.list_receipts(sq_forked) == []
    :ok = OdgnEcs.close(sq_forked)
  end
end
