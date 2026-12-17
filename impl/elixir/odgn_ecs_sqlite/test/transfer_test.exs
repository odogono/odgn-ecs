Code.require_file("../../odgn_ecs/test/support/transfer_cases.exs", __DIR__)

defmodule OdgnEcsSqlite.TransferTest do
  use ExUnit.Case, async: true

  alias OdgnEcs.{Column, Component, Error, SQL}

  defp schema(conn) do
    SQL.all!(conn, "SELECT type, name, sql FROM main.sqlite_master ORDER BY type, name")
  end

  defp systems_table?(rows) do
    Enum.any?(rows, &match?(["table", "ecs_systems", _], &1))
  end

  defp with_source(check) do
    {:ok, src} = OdgnEcs.open(":memory:")

    try do
      conn = OdgnEcsSqlite.conn!(src)
      [previous] = SQL.one!(conn, "PRAGMA query_only")

      try do
        check.(src, conn)
        refute src.backend.in_transaction?(src.state)
        assert {:ok, :idle} = Exqlite.Sqlite3.transaction_status(conn)
      after
        SQL.exec!(conn, "PRAGMA query_only=#{previous}")
      end
    after
      OdgnEcs.close(src)
    end
  end

  for mode <- [:normal, :query_only] do
    test "empty schedule leaves the schema unchanged (#{mode})" do
      with_source(fn src, conn ->
        before = schema(conn)
        refute systems_table?(before)
        id = OdgnEcs.world_id(src)
        if unquote(mode) == :query_only, do: SQL.exec!(conn, "PRAGMA query_only=ON")
        assert {:ok, snap} = OdgnEcs.snapshot(src)
        assert snap.systems == []
        assert snap.world_id == id
        assert schema(conn) == before
        assert {:ok, ^snap} = OdgnEcs.snapshot(src)
        assert schema(conn) == before
      end)
    end
  end

  test "the first write creates a schedule readable in query-only mode" do
    with_source(fn src, conn ->
      assert {:ok, %{systems: []}} = OdgnEcs.snapshot(src)
      :ok = OdgnEcs.record_system_run(src, "decay", 3000)
      written = schema(conn)
      assert systems_table?(written)
      SQL.exec!(conn, "PRAGMA query_only=ON")
      assert {:ok, snap} = OdgnEcs.snapshot(src)
      assert snap.systems == [{"decay", 3000}]
      assert {:ok, ^snap} = OdgnEcs.snapshot(src)
      assert schema(conn) == written
    end)
  end

  test "rolling back the first write leaves no schedule table" do
    with_source(fn src, conn ->
      before = schema(conn)
      :ok = OdgnEcs.begin(src)
      :ok = OdgnEcs.record_system_run(src, "decay", 3000)
      assert systems_table?(schema(conn))
      :ok = OdgnEcs.rollback(src)
      assert {:ok, %{systems: []}} = OdgnEcs.snapshot(src)
      assert schema(conn) == before
    end)
  end

  test "round-trips SQLite -> memory (advance) -> SQLite disk file losslessly" do
    dir = Path.join(System.tmp_dir!(), "odgn-ecs-transfer-#{System.unique_integer([:positive])}")
    File.mkdir_p!(dir)
    src_path = Path.join(dir, "src.db")
    dst_path = Path.join(dir, "dst.db")

    try do
      {:ok, src} = OdgnEcs.open(src_path)

      {:ok, src} =
        OdgnEcs.define(src, %Component{name: "stats", columns: [%Column{name: "hp", type: :int}]})

      {:ok, hero} = OdgnEcs.create(src)
      :ok = OdgnEcs.put(src, hero, "stats", %{"hp" => 10})
      :ok = OdgnEcs.define_collection(src, "notes", :string)
      :ok = OdgnEcs.host_put(src, "notes", "a", %{"ok" => true})
      orig_id = OdgnEcs.world_id(src)

      {:ok, snap} = OdgnEcs.snapshot(src)
      OdgnEcs.close(src)

      {:ok, mem, _} = OdgnEcs.restore(snap, nil, writer_generation: 2)
      engine = OdgnEcsEngine.new(mem)

      {{:ok, _}, engine} =
        OdgnEcsEngine.step(
          engine,
          fn step ->
            :ok = OdgnEcs.put(step.world, hero, "stats", %{"hp" => 25})
            :ok = OdgnEcs.host_put(step.world, "notes", "b", nil)
            :ok
          end,
          at: 1500,
          idempotency_key: "mem-step-1",
          receipt_result: %{"hp" => 25}
        )

      {:ok, snap2} = OdgnEcs.snapshot(engine.world)
      OdgnEcs.close(mem)

      {:ok, dst} = OdgnEcs.open(dst_path)
      {:ok, dst, _} = OdgnEcs.restore(snap2, dst, writer_generation: 3)
      OdgnEcs.close(dst)

      {:ok, reopened} = OdgnEcs.open(dst_path)
      assert OdgnEcs.world_id(reopened) == orig_id
      assert OdgnEcs.get(reopened, hero, "stats") == %{"hp" => 25}
      assert {:ok, [{"a", %{"ok" => true}}, {"b", nil}]} = OdgnEcs.host_scan(reopened, "notes")
      assert reopened.backend.engine_world_time(reopened.state) == 1500

      assert reopened.backend.engine_list_receipts(reopened.state) == [
               %{key: "mem-step-1", world_time: 1500, has_result: true, result: %{"hp" => 25}}
             ]

      OdgnEcs.close(reopened)
    after
      File.rm_rf!(dir)
    end
  end

  test "rejects unmapped custom SQL tables with :lossy_transfer without damaging source, and accepts explicit mappings" do
    {:ok, src} = OdgnEcs.open(":memory:")

    {:ok, src} =
      OdgnEcs.define(src, %Component{
        name: "tag",
        columns: [%Column{name: "label", type: :string}]
      })

    {:ok, eid} = OdgnEcs.create(src)
    :ok = OdgnEcs.put(src, eid, "tag", %{"label" => "keep"})

    conn = OdgnEcsSqlite.conn!(src)

    :ok =
      SQL.exec(
        conn,
        "CREATE TABLE host_outbox (seq INTEGER PRIMARY KEY, actor INTEGER NOT NULL, text TEXT NOT NULL)"
      )

    :ok =
      SQL.run!(
        conn,
        "INSERT INTO host_outbox (seq, actor, text) VALUES (1, ?1, ?2)",
        [eid, "hello"]
      )

    # Unmapped custom table fails with :lossy_transfer and leaves source intact
    assert {:error, %Error{kind: :lossy_transfer}} = OdgnEcs.snapshot(src)
    assert OdgnEcs.get(src, eid, "tag") == %{"label" => "keep"}
    assert SQL.all!(conn, "SELECT seq, actor, text FROM host_outbox") == [[1, eid, "hello"]]

    # Explicit mapping transfers custom SQL rows into a Host collection
    {:ok, snap} =
      OdgnEcs.snapshot(src,
        custom_tables: %{
          "host_outbox" => %{
            collection: "outbox",
            key_type: :int,
            key: & &1["seq"],
            value: fn row -> %{"actor" => row["actor"], "text" => row["text"]} end
          }
        }
      )

    {:ok, mem, _} = OdgnEcs.restore(snap, nil, writer_generation: 2)
    assert {:ok, [{1, %{"actor" => ^eid, "text" => "hello"}}]} = OdgnEcs.host_scan(mem, "outbox")

    # Explicit :ignore records the ignored table and drops its rows
    {:ok, ignored_snap} = OdgnEcs.snapshot(src, custom_tables: %{"host_outbox" => :ignore})
    assert ignored_snap.ignored_custom_tables == ["host_outbox"]

    {:ok, restored_ignored, meta} = OdgnEcs.restore(ignored_snap, nil, writer_generation: 3)
    assert meta.ignored_custom_tables == ["host_outbox"]
    OdgnEcs.close(restored_ignored)

    {:ok, forked} = OdgnEcs.fork(ignored_snap)
    assert OdgnEcs.host_collections(forked) == %{}

    OdgnEcs.close(src)
    OdgnEcs.close(mem)
    OdgnEcs.close(forked)
  end

  describe "custom SQL tables named like language built-ins" do
    # Paired with the TypeScript cases, where `constructor` is inherited by every plain object.
    setup do
      {:ok, src} = OdgnEcs.open(":memory:")
      conn = OdgnEcsSqlite.conn!(src)
      :ok = SQL.exec(conn, ~s[CREATE TABLE "constructor" (seq INTEGER PRIMARY KEY)])
      :ok = SQL.exec(conn, ~s[INSERT INTO "constructor" (seq) VALUES (1)])
      on_exit(fn -> OdgnEcs.close(src) end)
      %{src: src, conn: conn}
    end

    test "refuses an unmapped table without options", %{src: src, conn: conn} do
      assert {:error, %Error{kind: :lossy_transfer}} = OdgnEcs.snapshot(src)
      assert SQL.all!(conn, ~s[SELECT seq FROM "constructor"]) == [[1]]
    end

    test "transfers an explicit mapping into a Host collection named constructor", %{src: src} do
      {:ok, snap} =
        OdgnEcs.snapshot(src,
          custom_tables: %{
            "constructor" => %{
              collection: "constructor",
              key_type: :int,
              key: & &1["seq"],
              value: fn _ -> "kept" end
            }
          }
        )

      assert snap.ignored_custom_tables == []
      {:ok, mem, _} = OdgnEcs.restore(snap, nil, writer_generation: 2)
      assert {:ok, [{1, "kept"}]} = OdgnEcs.host_scan(mem, "constructor")
      OdgnEcs.close(mem)
    end

    test "records an explicit ignore and carries no mapped data", %{src: src} do
      {:ok, snap} = OdgnEcs.snapshot(src, custom_tables: %{"constructor" => :ignore})
      assert snap.ignored_custom_tables == ["constructor"]
      assert snap.host == %{collections: %{}, items: %{}}

      {:ok, restored, meta} = OdgnEcs.restore(snap, nil, writer_generation: 2)
      assert meta.ignored_custom_tables == ["constructor"]
      assert OdgnEcs.host_collections(restored) == %{}
      OdgnEcs.close(restored)

      {:ok, forked} = OdgnEcs.fork(snap)
      assert OdgnEcs.host_collections(forked) == %{}
      OdgnEcs.close(forked)
    end
  end

  test "only zero Frame time is eligible and custom tables count even when empty" do
    {:ok, dest} = OdgnEcs.open(":memory:")
    {:ok, snap} = OdgnEcs.snapshot(dest)
    conn = OdgnEcsSqlite.conn!(dest)
    :ok = SQL.exec(conn, "CREATE TABLE ecs_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)")
    :ok = SQL.exec(conn, "INSERT INTO ecs_meta VALUES ('time', '42')")
    assert {:error, %Error{kind: :lossy_transfer}} = OdgnEcs.fork(snap, dest)
    assert ["42"] = SQL.one!(conn, "SELECT value FROM ecs_meta")
    :ok = SQL.exec(conn, "UPDATE ecs_meta SET value = '0'")
    :ok = SQL.exec(conn, "INSERT INTO ecs_meta VALUES ('unknown', '0')")
    assert {:error, %Error{kind: :lossy_transfer}} = OdgnEcs.fork(snap, dest)
    :ok = SQL.exec(conn, "DELETE FROM ecs_meta WHERE key = 'unknown'")
    assert OdgnEcs.world_id(dest) == snap.world_id
    assert {:ok, _} = OdgnEcs.fork(snap, dest)
    :ok = SQL.exec(conn, "CREATE TABLE empty_host (id INTEGER PRIMARY KEY)")
    id = OdgnEcs.world_id(dest)

    assert {:error, %Error{kind: :lossy_transfer}} =
             OdgnEcs.restore(snap, dest, writer_generation: 1)

    assert OdgnEcs.world_id(dest) == id
    OdgnEcs.close(dest)
  end

  test "ignores empty ecs_meta (Discrepancy S1) but rejects non-empty ecs_meta with :lossy_transfer" do
    {:ok, src} = OdgnEcs.open(":memory:")
    conn = OdgnEcsSqlite.conn!(src)

    :ok = SQL.exec(conn, "CREATE TABLE ecs_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)")

    # Empty ecs_meta transfers cleanly without mapping
    assert {:ok, _snap} = OdgnEcs.snapshot(src)

    # Non-empty ecs_meta (e.g., TypeScript Frame time) must not be silently dropped
    :ok = SQL.run!(conn, "INSERT INTO ecs_meta (key, value) VALUES ('time', '42')", [])
    assert {:error, %Error{kind: :lossy_transfer}} = OdgnEcs.snapshot(src)

    # Explicit opt-out still succeeds
    assert {:ok, snap} = OdgnEcs.snapshot(src, custom_tables: %{"ecs_meta" => :ignore})
    assert snap.ignored_custom_tables == ["ecs_meta"]

    OdgnEcs.close(src)
  end

  test "failed restore rolls back SQLite destination World ID" do
    {:ok, src} = OdgnEcs.open(":memory:")

    {:ok, src} =
      OdgnEcs.define(src, %Component{
        name: "tag",
        columns: [%Column{name: "label", type: :string}]
      })

    {:ok, eid} = OdgnEcs.create(src)
    :ok = OdgnEcs.put(src, eid, "tag", %{"label" => "ok"})
    {:ok, snap} = OdgnEcs.snapshot(src)
    bad_snap = %{snap | data: %{"tag" => [{eid, %{"label" => 123}}]}}

    {:ok, dest} = OdgnEcs.open(":memory:")
    dest_id_before = OdgnEcs.world_id(dest)

    assert {:error, %Error{kind: :invalid_value}} =
             OdgnEcs.restore(bad_snap, dest, writer_generation: 2)

    assert OdgnEcs.world_id(dest) == dest_id_before
    assert OdgnEcs.entities(dest) == []

    OdgnEcs.close(src)
    OdgnEcs.close(dest)
  end

  test "rejects custom-table mapping key clashes with :lossy_transfer" do
    {:ok, src} = OdgnEcs.open(":memory:")
    :ok = OdgnEcs.define_collection(src, "outbox", :int)
    :ok = OdgnEcs.host_put(src, "outbox", 1, "existing")
    conn = OdgnEcsSqlite.conn!(src)

    :ok = SQL.exec(conn, "CREATE TABLE host_outbox (seq INTEGER PRIMARY KEY, text TEXT NOT NULL)")
    :ok = SQL.exec(conn, "INSERT INTO host_outbox (seq, text) VALUES (1, 'first'), (2, 'second')")

    # Clash with existing Host collection key
    assert {:error, %Error{kind: :lossy_transfer}} =
             OdgnEcs.snapshot(src,
               custom_tables: %{
                 "host_outbox" => %{collection: "outbox", key_type: :int, key: & &1["seq"]}
               }
             )

    # Duplicate key generated within the custom table itself
    assert {:error, %Error{kind: :lossy_transfer}} =
             OdgnEcs.snapshot(src,
               custom_tables: %{
                 "host_outbox" => %{collection: "mapped", key_type: :int, key: fn _ -> 42 end}
               }
             )

    OdgnEcs.close(src)
  end
end
