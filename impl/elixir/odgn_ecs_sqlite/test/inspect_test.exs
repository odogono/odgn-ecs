defmodule OdgnEcsSqlite.InspectTest do
  use ExUnit.Case, async: true
  alias OdgnEcs.SQL

  test "inspection works on a query-only connection and preserves changes" do
    {:ok, world} = OdgnEcs.open(":memory:")

    try do
      {:ok, world} = OdgnEcs.define(world, %OdgnEcs.Component{name: "tag", columns: []})
      {:ok, id} = OdgnEcs.create(world)
      :ok = OdgnEcs.put(world, id, "tag", %{})
      conn = OdgnEcsSqlite.conn!(world)
      schema = fn -> SQL.all!(conn, "SELECT name FROM main.sqlite_master ORDER BY name") end
      before = schema.()
      SQL.exec!(conn, "PRAGMA query_only=ON")
      assert {:ok, [_]} = OdgnEcs.Inspect.definitions(world)
      assert {:ok, [%{id: ^id}]} = OdgnEcs.Inspect.entities(world)

      assert {:ok, %{definition_name: nil, lineage: [], components: %{"tag" => %{}}}} =
               OdgnEcs.Inspect.entity(world, id)

      assert schema.() == before
      SQL.exec!(conn, "PRAGMA query_only=OFF")
      assert [{^id, "tag", :added, %{}}] = OdgnEcs.take_changes(world)
    after
      OdgnEcs.close(world)
    end
  end
end
