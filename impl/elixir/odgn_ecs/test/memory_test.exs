defmodule OdgnEcs.MemoryTest do
  use ExUnit.Case, async: true

  alias OdgnEcs.{Column, Component, Error}

  @pos %Component{
    name: "pos",
    columns: [%Column{name: "x", type: :int}, %Column{name: "y", type: :int}]
  }

  test "open/0 and open/1 with options default to a fresh private memory World" do
    {:ok, w1} = OdgnEcs.open()
    assert w1.backend == OdgnEcs.Memory
    assert :ets.info(w1.state.table) != :undefined
    :ok = OdgnEcs.close(w1)
    assert :ets.info(w1.state.table) == :undefined

    {:ok, w2} = OdgnEcs.open([])
    assert w2.backend == OdgnEcs.Memory
    :ok = OdgnEcs.close(w2)
  end

  test "exiting the owning process discards the memory World automatically" do
    parent = self()

    {pid, ref} =
      spawn_monitor(fn ->
        {:ok, world} = OdgnEcs.open()
        {:ok, world} = OdgnEcs.define(world, @pos)
        {:ok, eid} = OdgnEcs.create(world)
        :ok = OdgnEcs.put(world, eid, "pos", %{"x" => 1, "y" => 2})
        send(parent, {:table, world.state.table})
      end)

    assert_receive {:table, table}
    assert_receive {:DOWN, ^ref, :process, ^pid, :normal}
    assert :ets.info(table) == :undefined
  end

  test "simultaneous memory Worlds are completely isolated" do
    {:ok, a} = OdgnEcs.open()
    {:ok, b} = OdgnEcs.open()

    {:ok, a} = OdgnEcs.define(a, @pos)
    {:ok, b} = OdgnEcs.define(b, @pos)

    {:ok, ea} = OdgnEcs.create(a)
    {:ok, eb} = OdgnEcs.create(b)
    assert ea == 1
    assert eb == 1

    :ok = OdgnEcs.put(a, ea, "pos", %{"x" => 1, "y" => 2})
    :ok = OdgnEcs.put(b, eb, "pos", %{"x" => 9, "y" => 8})

    assert OdgnEcs.get(a, ea, "pos") == %{"x" => 1, "y" => 2}
    assert OdgnEcs.get(b, eb, "pos") == %{"x" => 9, "y" => 8}

    :ok = OdgnEcs.delete(a, ea)
    assert OdgnEcs.exists?(a, ea) == false
    assert OdgnEcs.exists?(b, eb) == true
    assert OdgnEcs.get(b, eb, "pos") == %{"x" => 9, "y" => 8}

    :ok = OdgnEcs.close(a)
    :ok = OdgnEcs.close(b)
  end

  @tag :tmp_dir
  test "unavailable SQLite or unknown backends fail clearly and never fall back to memory", %{
    tmp_dir: dir
  } do
    path = Path.join(dir, "world.db")
    assert {:error, %Error{kind: :unavailable_backend}} = OdgnEcs.open(":memory:")
    assert {:error, %Error{kind: :unavailable_backend}} = OdgnEcs.open(path)
    assert {:error, %Error{kind: :unavailable_backend}} = OdgnEcs.storage_format(path)
    assert {:error, %Error{kind: :unavailable_backend}} = OdgnEcs.open(backend: :nonexistent)
    assert {:error, %Error{kind: :unavailable_backend}} = OdgnEcs.open(backend: OdgnEcs.SQLite)
    assert {:error, %Error{kind: :unavailable_backend}} = OdgnEcs.open(exclusive: true)

    assert {:error, %Error{kind: :unavailable_backend}} =
             OdgnEcs.open(Path.join(dir, "ignored.db"), backend: OdgnEcs.Memory)
  end
end
