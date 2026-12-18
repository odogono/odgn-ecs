defmodule OdgnEcsSqlite.ReloadTest do
  use ExUnit.Case, async: true
  alias OdgnEcs.Reload

  @tag :tmp_dir
  test "a reopened World needs verified Build evidence", %{tmp_dir: dir} do
    path = Path.join(dir, "world.db")
    {:ok, build} = OdgnEdl.compose("entity {} entity gate {}")
    {:ok, current} = OdgnEdl.compose("entity gate {}")
    {:ok, first} = OdgnEcs.open(path)
    {:ok, first} = OdgnEdl.build(first, build)
    {:ok, first, _} = OdgnEdl.migrate(first, current)
    :ok = OdgnEcs.close(first)
    {:ok, world} = OdgnEcs.open(path)

    try do
      missing = Reload.new(world, composition: current)
      assert {:restart_required, [%{kind: :missing_build}]} = Reload.preflight(missing, %{})
      verified = Reload.new(world, composition: current, build_composition: build)
      assert {:restart_required, [%{kind: :anonymous_changed}]} = Reload.preflight(verified, %{})
      assert {:ready, _} = Reload.preflight(verified, %{edl: build})
    after
      OdgnEcs.close(world)
    end
  end
end
