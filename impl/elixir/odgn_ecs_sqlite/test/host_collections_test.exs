defmodule OdgnEcs.HostCollectionsTest do
  use ExUnit.Case, async: true

  alias OdgnEcs.Error

  @tag :tmp_dir
  test "preserves definitions, key types, nil vs :not_found, and ordering across SQLite reopen",
       %{
         tmp_dir: dir
       } do
    path = Path.join(dir, "world.db")

    {:ok, w1} = OdgnEcs.open(path)
    :ok = OdgnEcs.define_collection(w1, "notes", :string)
    :ok = OdgnEcs.define_collection(w1, "seq", :int)
    :ok = OdgnEcs.host_put(w1, "notes", "a", %{"ok" => true})
    :ok = OdgnEcs.host_put(w1, "notes", "b", nil)
    :ok = OdgnEcs.host_put(w1, "notes", "\uE000", "pua")
    :ok = OdgnEcs.host_put(w1, "notes", "😀", "emoji")
    :ok = OdgnEcs.host_put(w1, "seq", 10, "ten")
    :ok = OdgnEcs.host_put(w1, "seq", -2, "neg")
    :ok = OdgnEcs.host_put(w1, "seq", 2, "two")
    :ok = OdgnEcs.close(w1)

    {:ok, w2} = OdgnEcs.open(path)
    assert OdgnEcs.host_collections(w2) == %{"notes" => :string, "seq" => :int}
    assert OdgnEcs.host_get(w2, "notes", "b") == {:ok, nil}
    assert OdgnEcs.host_get(w2, "notes", "missing") == :not_found
    assert OdgnEcs.host_count(w2, "notes") == {:ok, 4}

    assert OdgnEcs.host_scan(w2, "notes") ==
             {:ok,
              [
                {"a", %{"ok" => true}},
                {"b", nil},
                {"\uE000", "pua"},
                {"😀", "emoji"}
              ]}

    assert OdgnEcs.host_scan(w2, "seq") == {:ok, [{-2, "neg"}, {2, "two"}, {10, "ten"}]}

    assert {:error, %Error{kind: :incompatible_change}} =
             OdgnEcs.define_collection(w2, "notes", :int)

    :ok = OdgnEcs.close(w2)
  end

  test "rejects non-JSON values on both memory and SQLite backends" do
    {:ok, mem} = OdgnEcs.open()
    {:ok, sql} = OdgnEcs.open(":memory:")

    for world <- [mem, sql] do
      :ok = OdgnEcs.define_collection(world, "kv", :string)

      for bad <- [
            :atom_value,
            {:tuple, 1},
            self(),
            %{atom_key: 1},
            [1, {:nested}],
            <<0xFE>>,
            %{<<0xFE>> => 1}
          ] do
        assert {:error, %Error{kind: :invalid_value}} = OdgnEcs.host_put(world, "kv", "k", bad)
      end

      assert {:error, %Error{kind: :invalid_value}} = OdgnEcs.host_put(world, "kv", <<0xFF>>, 1)
      assert {:error, %Error{kind: :invalid_value}} = OdgnEcs.host_get(world, "kv", <<0xFF>>)
      assert OdgnEcs.host_count(world, "kv") == {:ok, 0}
      :ok = OdgnEcs.close(world)
    end
  end
end
