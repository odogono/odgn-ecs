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

  @tag :tmp_dir
  test "commit the baseline and reject approval across reopen, Restore and Fork", %{tmp_dir: dir} do
    path = Path.join(dir, "world.db")
    {:ok, world} = OdgnEcs.open(path)
    {:ok, original} = OdgnEdl.compose("def p { x: int } entity gate { p { x: 10 } }")
    {:ok, world} = OdgnEdl.build(world, original)
    session = Reload.new(world, composition: original)
    {:ready, plan} = Reload.preflight(session, %{edl: "entity gate {p {x:15}}"})
    assert {:applied, next, _} = Reload.apply(session, plan)
    {:ready, pending} = Reload.preflight(next, %{edl: "entity gate {p {x:20}}"})
    {:ok, snapshot} = OdgnEcs.snapshot(world)
    :ok = OdgnEcs.close(world)
    assert {:stale, _} = Reload.apply(next, pending)

    {:ok, reopened} = OdgnEcs.open(path)
    {:ok, restored, _} = OdgnEcs.restore(snapshot, nil, writer_generation: 2)
    {:ok, forked} = OdgnEcs.fork(snapshot)

    for target <- [reopened, restored, forked] do
      try do
        fresh = Reload.new(target, composition: next.composition, build_composition: original)
        assert {:stale, _} = Reload.apply(fresh, pending)
        assert OdgnEcs.get(target, 1, "p") == %{"x" => 15}
        assert {:ready, %{entities: [%{changes: []}]}} = Reload.preflight(fresh, %{})
      after
        OdgnEcs.close(target)
      end
    end
  end
end
