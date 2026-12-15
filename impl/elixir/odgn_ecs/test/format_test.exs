# Runs corpus/format (corpus/README.md) against World files on disk, as
# impl/ts/ecs/src/store/__test__/format.test.ts does.
defmodule OdgnEcs.FormatTest do
  use ExUnit.Case, async: true

  alias Exqlite.Sqlite3
  alias OdgnEcs.{Error, Format, SQL}

  @moduletag :tmp_dir

  for {file, label, spec} <- OdgnEcs.Corpus.suite!("format") do
    @external_resource file

    describe label do
      for c <- spec["cases"] do
        test c["name"], %{tmp_dir: dir} do
          run_case(unquote(Macro.escape(c)), dir)
        end
      end
    end
  end

  defp run_case(c, dir) do
    path = Path.join(dir, "world.db")
    set_up(path, c["setup"])

    expected = Map.new(c["format"], fn {k, v} -> {String.to_atom(k), status(k, v)} end)
    assert OdgnEcs.storage_format(path) == {:ok, Map.put(expected, :supported, Format.current())}

    case c["open"] do
      %{"error" => kind, "mentions" => mentions} ->
        assert {:error, %Error{kind: actual, message: message}} = OdgnEcs.open(path)
        assert actual == String.to_atom(kind)
        for m <- mentions, do: assert(message =~ m)

      %{"components" => components} = open ->
        {:ok, world} = OdgnEcs.open(path)

        try do
          assert world.components |> Map.keys() |> Enum.sort() == components

          for [eid, name, data] <- open["get"] || [],
              do: assert(OdgnEcs.get(world, eid, name) == data)
        after
          OdgnEcs.close(world)
        end
    end

    after_ = c["after"]
    rows = after_["rows"] || %{}
    actual = inspect_file(path, Map.keys(rows))
    assert actual.marker == after_["marker"]
    assert actual.tables == after_["tables"]
    assert actual.rows == rows
    if mode = after_["journal_mode"], do: assert(actual.journal == mode)
  end

  defp status("status", v), do: String.to_atom(v)
  defp status(_, v), do: v

  # Writes the case's file with SQLite alone, as another release would
  defp set_up(path, sql) do
    {:ok, conn} = Sqlite3.open(path)

    try do
      for s <- sql, do: SQL.exec!(conn, s)
    after
      Sqlite3.close(conn)
    end
  end

  # What the closed file holds, read with SQLite alone
  defp inspect_file(path, tables) do
    {:ok, conn} = Sqlite3.open(path, mode: :readonly)

    try do
      [journal] = SQL.one!(conn, "PRAGMA journal_mode")
      [marker] = SQL.one!(conn, "PRAGMA user_version")

      names =
        conn
        |> SQL.all!(
          "SELECT name FROM sqlite_master WHERE type = 'table' " <>
            "AND name NOT LIKE 'sqlite_%' ORDER BY name"
        )
        |> List.flatten()

      rows = Map.new(tables, &{&1, SQL.all!(conn, "SELECT * FROM #{SQL.ident(&1)} ORDER BY 1")})
      %{journal: journal, marker: marker, tables: names, rows: rows}
    after
      Sqlite3.close(conn)
    end
  end

  test "a file that doesn't exist is a new World", %{tmp_dir: dir} do
    assert {:ok, %{status: :new, format: nil}} =
             OdgnEcs.storage_format(Path.join(dir, "missing.db"))

    refute File.exists?(Path.join(dir, "missing.db"))
  end

  test "a new World gets a persistent World ID and accepts a Host-supplied UUID", %{tmp_dir: dir} do
    path = Path.join(dir, "world.db")
    {:ok, world} = OdgnEcs.open(path)
    id = OdgnEcs.world_id(world)
    assert id =~ ~r/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
    :ok = OdgnEcs.close(world)

    {:ok, reopened} = OdgnEcs.open(path)
    assert OdgnEcs.world_id(reopened) == id
    :ok = OdgnEcs.close(reopened)

    supplied = "550E8400-E29B-41D4-A716-446655440000"
    path2 = Path.join(dir, "supplied.db")
    {:ok, w2} = OdgnEcs.open(path2, world_id: supplied)
    assert OdgnEcs.world_id(w2) == String.downcase(supplied)
    :ok = OdgnEcs.close(w2)

    assert {:error, %Error{kind: :invalid_value}} =
             OdgnEcs.open(path2, world_id: "660e8400-e29b-41d4-a716-446655440000")

    assert {:error, %Error{kind: :invalid_value}} = OdgnEcs.open(world_id: "not-a-uuid")

    # Format check runs before world_id validation (matching spec/storage.md and TypeScript)
    newer = Path.join(dir, "newer.db")
    set_up(newer, ["PRAGMA user_version = 3"])
    assert {:error, %Error{kind: :newer_format}} = OdgnEcs.open(newer, world_id: "not-a-uuid")
  end

  test "independent upgrades of two format 1 copies generate distinct World IDs", %{tmp_dir: dir} do
    copy_a = Path.join(dir, "a.db")
    copy_b = Path.join(dir, "b.db")

    set_up(copy_a, [
      "CREATE TABLE entities (eid INTEGER PRIMARY KEY)",
      "CREATE TABLE ecs_components (name TEXT PRIMARY KEY, columns TEXT NOT NULL)",
      "PRAGMA user_version = 1"
    ])

    File.cp!(copy_a, copy_b)

    {:ok, w_a} = OdgnEcs.open(copy_a)
    {:ok, w_b} = OdgnEcs.open(copy_b)
    id_a = OdgnEcs.world_id(w_a)
    id_b = OdgnEcs.world_id(w_b)
    assert id_a != id_b
    :ok = OdgnEcs.close(w_a)
    :ok = OdgnEcs.close(w_b)

    post_copy = Path.join(dir, "post.db")
    File.cp!(copy_a, post_copy)
    {:ok, w_c} = OdgnEcs.open(post_copy)
    assert OdgnEcs.world_id(w_c) == id_a
    :ok = OdgnEcs.close(w_c)
  end
end
