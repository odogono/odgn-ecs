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
end
