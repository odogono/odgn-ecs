defmodule OdgnEcsSqlite.TransferTest do
  use ExUnit.Case, async: true

  alias OdgnEcs.{Column, Component, Corpus, CorpusBackends, Error, SQL}

  defp resolve_refs(%{"$ref" => label}, ids), do: Map.fetch!(ids, label)

  defp resolve_refs(map, ids) when is_map(map) do
    Map.new(map, fn {k, v} -> {k, resolve_refs(v, ids)} end)
  end

  defp resolve_refs(other, _ids), do: other

  defp build_component(spec) do
    cols =
      for c <- spec["columns"] do
        %Column{
          name: c["name"],
          type: String.to_existing_atom(c["type"]),
          optional: Map.get(c, "optional", true),
          unique: Map.get(c, "unique", false),
          default: Map.get(c, "default"),
          index: Map.get(c, "index", false),
          case_insensitive: Map.get(c, "case_insensitive", false),
          on_delete: String.to_existing_atom(Map.get(c, "on_delete", "restrict"))
        }
      end

    %Component{
      name: spec["name"],
      columns: cols,
      play_state: Map.get(spec, "play_state", false),
      buildable: Map.get(spec, "buildable", false)
    }
  end

  defp timer(owner),
    do: %{owner: owner, script: "test", name: "timer", message: "fire", at: 10, args: "[]"}

  defp populate(source, setup) do
    last_timer =
      if count = setup["retired_timers"] do
        :ok = source.backend.engine_ensure(source.state)
        {:ok, owner} = OdgnEcs.create(source)

        last =
          Enum.reduce(1..count, 0, fn _, _ ->
            {:ok, id} = source.backend.engine_schedule_timer(source.state, timer(owner))
            id
          end)

        :ok = OdgnEcs.delete(source, owner)
        last
      else
        0
      end

    if hash = setup["edl_hash"], do: :ok = source.backend.edl_put_hash(source.state, hash)

    source =
      Enum.reduce(setup["components"] || [], source, fn comp, w ->
        {:ok, w} = OdgnEcs.define(w, build_component(comp))
        w
      end)

    ids =
      Enum.reduce(setup["entities"] || [], %{}, fn e, acc ->
        {:ok, eid} = OdgnEcs.create(source)
        acc = Map.put(acc, e["id"], eid)

        for {comp, data} <- e["components"] || %{} do
          :ok = OdgnEcs.put(source, eid, comp, resolve_refs(data, acc))
        end

        acc
      end)

    for del <- setup["delete"] || [] do
      :ok = OdgnEcs.delete(source, Map.fetch!(ids, del))
    end

    for {name, at} <- setup["system_runs"] || %{} do
      :ok = OdgnEcs.record_system_run(source, name, at)
    end

    for {name, col} <- setup["host_collections"] || %{} do
      kt = String.to_existing_atom(col["key_type"])
      :ok = OdgnEcs.define_collection(source, name, kt)

      for [k, v] <- col["items"] do
        :ok = OdgnEcs.host_put(source, name, k, v)
      end
    end

    b = source.backend
    s = source.state

    if setup["world_time"] != nil or (setup["timers"] || []) != [] or
         (setup["waiting"] || []) != [] or (setup["receipts"] || []) != [] do
      :ok = b.engine_ensure(s)
      if setup["world_time"] != nil, do: :ok = b.engine_put_world_time(s, setup["world_time"])

      for t <- setup["timers"] || [] do
        {:ok, _} =
          b.engine_schedule_timer(s, %{
            owner: Map.fetch!(ids, t["owner"]),
            script: t["script"],
            name: t["name"],
            at: t["at"],
            message: t["message"],
            args: t["args"]
          })
      end

      for w <- setup["waiting"] || [] do
        actor = if w["actor"] == nil, do: nil, else: Map.fetch!(ids, w["actor"])
        {:ok, _} = b.engine_insert_waiting(s, actor, w["input"])
      end

      for r <- setup["receipts"] || [] do
        rec =
          %{key: r["key"], world_time: r["world_time"], has_result: r["has_result"]}
          |> then(fn m -> if r["has_result"], do: Map.put(m, :result, r["result"]), else: m end)

        :ok = b.engine_put_receipt(s, rec)
      end
    end

    {source, ids, last_timer}
  end

  defp run_case(backend_name, c) do
    {:ok, source} = CorpusBackends.open(backend_name)
    {source, ids, _} = populate(source, c["setup"])
    if c["open_transaction"], do: :ok = OdgnEcs.begin(source)

    {:ok, dest} = CorpusBackends.open(backend_name)
    {dest, _, last_timer} = populate(dest, c["destination"] || %{})
    # The owner alone would block transfer, so also check the timer category.
    if (c["destination"]["timers"] || []) != [] do
      assert dest.backend.present_state(dest.state).timers
    end

    if c["non_empty_destination"], do: {:ok, _} = OdgnEcs.create(dest)

    {:ok, before} = OdgnEcs.snapshot(dest)

    result =
      with {:ok, snap} <- OdgnEcs.snapshot(source) do
        case c["mode"] do
          "restore" ->
            opts =
              if c["writer_generation"],
                do: [writer_generation: c["writer_generation"]],
                else: []

            OdgnEcs.restore(snap, dest, opts)

          "fork" ->
            opts =
              case c["clear_host_collections"] do
                nil ->
                  []

                names ->
                  [transform_host_collections: Map.new(names, &{&1, :clear})]
              end

            OdgnEcs.fork(snap, dest, opts)
        end
      end

    if c["open_transaction"], do: :ok = OdgnEcs.rollback(source)

    case c["expect_error"] do
      nil ->
        exp = c["expect"]

        target =
          case result do
            {:ok, w, %{writer_generation: _}} -> w
            {:ok, w} -> w
          end

        if exp["same_world_id"] do
          assert OdgnEcs.world_id(target) == OdgnEcs.world_id(source)
        else
          refute OdgnEcs.world_id(target) == OdgnEcs.world_id(source)
        end

        assert OdgnEcs.entities(target) == Enum.map(exp["entities"], &Map.fetch!(ids, &1))

        for [label, name, data] <- exp["get"] || [] do
          assert OdgnEcs.get(target, Map.fetch!(ids, label), name) == resolve_refs(data, ids)
        end

        timer_ids = Enum.map(source.backend.engine_list_timers(source.state, []), & &1["id"])

        assert Enum.map(target.backend.engine_list_timers(target.state, []), & &1["id"]) ==
                 timer_ids

        assert target.backend.engine_world_time(target.state) == exp["world_time"]
        assert OdgnEcs.system_runs(target) == exp["system_runs"]

        actual_timers =
          target.backend.engine_list_timers(target.state, [])
          |> Enum.map(&Map.take(&1, ["owner", "script", "name", "at", "message", "args"]))

        expected_timers =
          Enum.map(exp["timers"], fn t ->
            Map.put(t, "owner", Map.fetch!(ids, t["owner"]))
          end)

        assert actual_timers == expected_timers

        expected_waiting =
          Enum.map(exp["abandoned_waiting"], fn w ->
            %{
              actor: if(w["actor"] == nil, do: nil, else: Map.fetch!(ids, w["actor"])),
              input: w["input"]
            }
          end)

        assert target.backend.engine_take_waiting(target.state) == expected_waiting

        expected_cols =
          Map.new(exp["host_collections"], fn {k, v} ->
            {k, String.to_existing_atom(v["key_type"])}
          end)

        assert OdgnEcs.host_collections(target) == expected_cols

        for {name, col} <- exp["host_collections"] do
          {:ok, items} = OdgnEcs.host_scan(target, name)
          assert items == Enum.map(col["items"], fn [k, v] -> {k, v} end)
        end

        expected_receipts =
          Enum.map(exp["receipts"], fn r ->
            %{key: r["key"], world_time: r["world_time"], has_result: r["has_result"]}
            |> then(fn m -> if r["has_result"], do: Map.put(m, :result, r["result"]), else: m end)
          end)

        assert target.backend.engine_list_receipts(target.state) == expected_receipts
        if exp["changes_empty"], do: assert(OdgnEcs.take_changes(target) == [])

        {:ok, next_eid} = OdgnEcs.create(target)
        assert next_eid == Map.fetch!(ids, exp["next_eid_after"]) + 1

        if timer_ids != [] do
          {:ok, id} = target.backend.engine_schedule_timer(target.state, timer(next_eid))
          assert id > Enum.max([last_timer | timer_ids])
        end

      kind ->
        assert {:ok, ^before} = OdgnEcs.snapshot(dest)
        assert {:error, %Error{kind: actual}} = result
        assert Atom.to_string(actual) == kind
    end

    OdgnEcs.close(source)
    OdgnEcs.close(dest)
  end

  for backend_name <- CorpusBackends.names() do
    test "#{backend_name} Fork leaves a Host transaction open for the Host to commit" do
      {:ok, dest} = CorpusBackends.open(unquote(backend_name))
      {:ok, snap} = OdgnEcs.snapshot(dest)

      transform = fn host ->
        :ok = OdgnEcs.begin(dest)
        {:ok, _} = OdgnEcs.create(dest)
        host
      end

      assert {:error, %Error{kind: :uncommitted_transaction}} =
               OdgnEcs.fork(snap, dest, transform_host_collections: transform)

      assert dest.backend.in_transaction?(dest.state)
      assert :ok = OdgnEcs.commit(dest)
      assert OdgnEcs.entities(dest) == [1]
      assert OdgnEcs.world_id(dest) == snap.world_id
      OdgnEcs.close(dest)
    end

    test "#{backend_name} Fork rechecks the destination without undoing or repeating a Host write" do
      {:ok, dest} = CorpusBackends.open(unquote(backend_name))
      {:ok, snap} = OdgnEcs.snapshot(dest)

      transform = fn host ->
        send(self(), :transform)
        {:ok, _} = OdgnEcs.create(dest)
        host
      end

      for _ <- 1..2 do
        assert {:error, %Error{kind: :lossy_transfer}} =
                 OdgnEcs.fork(snap, dest, transform_host_collections: transform)
      end

      assert_received :transform
      refute_received :transform
      assert OdgnEcs.entities(dest) == [1]
      assert OdgnEcs.world_id(dest) == snap.world_id
      OdgnEcs.close(dest)
    end

    for {_path, label, spec} <- Corpus.suite!("transfer") do
      describe "#{backend_name} > #{label}" do
        for c <- spec["cases"] do
          @case_data c
          @backend_name backend_name
          test c["name"] do
            run_case(@backend_name, @case_data)
          end
        end
      end
    end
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
