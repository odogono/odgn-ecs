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

  test "a query-only connection reads live EDL names and Lineage" do
    {:ok, world} = OdgnEcs.open(":memory:")

    try do
      {:ok, world, _} = OdgnEdl.load(world, "atom door {}\nentity gate: door {}")
      id = OdgnEdl.entity_named(world, "gate")
      SQL.exec!(OdgnEcsSqlite.conn!(world), "PRAGMA query_only=ON")
      assert {:ok, [%{id: ^id, lifetime: token}]} = OdgnEcs.Inspect.entities(world)

      assert {:ok, %{definition_name: "gate", lineage: ["door"], lifetime: ^token}} =
               OdgnEcs.Inspect.entity(world, id)
    after
      OdgnEcs.close(world)
    end
  end

  test "inspection fails safely after the opener exits and generations are lost" do
    task =
      Task.async(fn ->
        {:ok, world} = OdgnEcs.open(":memory:")
        {:ok, id} = OdgnEcs.create(world)
        {world, id}
      end)

    ref = Process.monitor(task.pid)
    {world, id} = Task.await(task)
    assert_receive {:DOWN, ^ref, :process, _, _}

    try do
      assert OdgnEcs.exists?(world, id)
      assert {:error, :unavailable} = OdgnEcs.Inspect.entity(world, id)
      assert {:error, :unavailable} = OdgnEcs.Inspect.entities(world)
      assert {:error, :unavailable} = OdgnEcs.Inspect.definitions(world)
    after
      OdgnEcs.close(world)
    end
  end
end
