defmodule OdgnEcs.HostCollectionsTest do
  use ExUnit.Case, async: true

  alias OdgnEcs.Error

  test "rejects non-JSON and invalid UTF-8 values and keys on memory backend" do
    {:ok, world} = OdgnEcs.open()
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
