defmodule OdgnEcs.SQLite.SelectConsistencyTest do
  use ExUnit.Case, async: true

  alias OdgnEcs.{Column, Component, SQL}
  alias Exqlite.Sqlite3

  # Another connection swaps the values of two components in one transaction,
  # so exactly one entity holds "A" in every state a select can see
  test "a select's JSON conditions and data come from one state while another connection writes" do
    dir = Path.join(System.tmp_dir!(), "odgn-ecs-select-#{System.unique_integer([:positive])}")
    File.mkdir_p!(dir)
    on_exit(fn -> File.rm_rf!(dir) end)
    path = Path.join(dir, "world.db")

    names = Enum.map(1..61, &"w#{&1}")
    {:ok, world} = OdgnEcs.open(path)

    world =
      Enum.reduce(["v" | names], world, fn name, world ->
        c = %Component{name: name, columns: [%Column{name: "j", type: :json}]}
        {:ok, world} = OdgnEcs.define(world, c)
        world
      end)

    {:ok, a} = OdgnEcs.create(world)
    {:ok, b} = OdgnEcs.create(world)
    :ok = OdgnEcs.put(world, a, "v", %{"j" => "A"})
    :ok = OdgnEcs.put(world, b, "v", %{"j" => "B"})

    writer =
      Task.async(fn ->
        {:ok, conn} = Sqlite3.open(path)
        SQL.exec!(conn, "PRAGMA busy_timeout = 5000")

        for _ <- 1..300 do
          SQL.exec!(conn, ~s|UPDATE c_v SET j = CASE j WHEN '"A"' THEN '"B"' ELSE '"A"' END|)
        end

        Sqlite3.close(conn)
      end)

    read_until_done(world, writer, names)

    # The read transaction has ended, and one inside a transaction leaves it open
    :ok = OdgnEcs.begin(world)
    assert [_] = OdgnEcs.select(world, names, where: [{"v", "j", "A"}])
    :ok = OdgnEcs.rollback(world)
    :ok = OdgnEcs.close(world)
  end

  defp read_until_done(world, writer, names) do
    where = [{"v", "j", "A"}]
    assert [{_, %{"v" => %{"j" => "A"}}}] = OdgnEcs.select(world, ["v"], where: where)
    assert [{_, %{"v" => %{"j" => "A"}}}] = OdgnEcs.select(world, names ++ ["v"], where: where)

    if Task.yield(writer, 0) == nil, do: read_until_done(world, writer, names)
  end
end
