defmodule OdgnEcs.SQLite.SafeIntegersTest do
  use ExUnit.Case, async: true

  alias OdgnEcs.{Column, Component, Error, SQL}

  @nums %Component{
    name: "nums",
    columns: [
      %Column{name: "i", type: :int},
      %Column{name: "ref", type: :eid},
      %Column{name: "j", type: :json},
      %Column{name: "a", type: :array},
      %Column{name: "f", type: :float}
    ]
  }

  defp open_temp_path do
    dir = Path.join(System.tmp_dir!(), "odgn-ecs-safe-int-#{System.unique_integer([:positive])}")
    File.mkdir_p!(dir)
    on_exit(fn -> File.rm_rf!(dir) end)
    Path.join(dir, "world.db")
  end

  test "conditions take integers beyond 64 bits and refuse values with no JSON form" do
    huge = 0x8000000000000000

    for target <- [nil, ":memory:"] do
      {:ok, world} = OdgnEcs.open(target)
      {:ok, world} = OdgnEcs.define(world, @nums)
      {:ok, eid} = OdgnEcs.create(world)
      :ok = OdgnEcs.put(world, eid, "nums", %{"i" => 5, "f" => 1.0e20})
      where = fn prop, op, value -> OdgnEcs.query(world, where: [{"nums", prop, op, value}]) end

      assert where.("i", :<, huge) == [eid]
      assert where.("i", :>, -huge - 1) == [eid]
      assert where.("i", :==, huge) == []
      assert where.("i", :in, [huge, 5]) == [eid]
      assert where.("f", :>, huge) == [eid]
      assert where.("j", :!=, huge) == [eid]
      assert_raise ArgumentError, fn -> where.("j", :==, {1, 2}) end
      :ok = OdgnEcs.close(world)
    end
  end

  test "keeps reading legacy exact 64-bit SQLite INTEGERs beyond ±(2^53 - 1) and refuses REAL in int/eid columns" do
    path = open_temp_path()
    {:ok, world} = OdgnEcs.open(path)
    {:ok, world} = OdgnEcs.define(world, @nums)
    {:ok, target} = OdgnEcs.create(world)
    {:ok, big_pos} = OdgnEcs.create(world)
    {:ok, big_neg} = OdgnEcs.create(world)
    {:ok, max64} = OdgnEcs.create(world)
    {:ok, min64} = OdgnEcs.create(world)
    {:ok, real_frac} = OdgnEcs.create(world)
    {:ok, real_legacy} = OdgnEcs.create(world)
    {:ok, real_huge} = OdgnEcs.create(world)
    {:ok, real_eid} = OdgnEcs.create(world)

    :ok = OdgnEcs.put(world, target, "nums", %{"i" => 9_007_199_254_740_991, "f" => 1.0e20})

    conn = OdgnEcs.SQLite.conn!(world)
    SQL.exec!(conn, "PRAGMA foreign_keys = OFF")
    SQL.exec!(conn, "INSERT INTO c_nums (eid, i) VALUES (#{big_pos}, 9007199254740992)")
    SQL.exec!(conn, "INSERT INTO c_nums (eid, i) VALUES (#{big_neg}, -9007199254740992)")
    SQL.exec!(conn, "INSERT INTO c_nums (eid, i) VALUES (#{max64}, 9223372036854775807)")
    SQL.exec!(conn, "INSERT INTO c_nums (eid, i) VALUES (#{min64}, -9223372036854775808)")
    SQL.exec!(conn, "INSERT INTO c_nums (eid, i) VALUES (#{real_frac}, 2.5)")
    SQL.exec!(conn, "INSERT INTO c_nums (eid, i) VALUES (#{real_legacy}, 1.2345678901234567e19)")
    SQL.exec!(conn, "INSERT INTO c_nums (eid, i) VALUES (#{real_huge}, 1e20)")
    SQL.exec!(conn, "INSERT INTO c_nums (eid, ref) VALUES (#{real_eid}, 1e20)")
    SQL.exec!(conn, "PRAGMA foreign_keys = ON")
    :ok = OdgnEcs.close(world)

    # Reopening succeeds
    {:ok, reopened} = OdgnEcs.open(path)

    # Exact 64-bit SQLite INTEGERs remain readable in Elixir (ADR 0014)
    assert OdgnEcs.get(reopened, target, "nums")["i"] == 9_007_199_254_740_991
    assert OdgnEcs.get(reopened, target, "nums")["f"] == 1.0e20
    assert OdgnEcs.get(reopened, big_pos, "nums")["i"] == 9_007_199_254_740_992
    assert OdgnEcs.get(reopened, big_neg, "nums")["i"] == -9_007_199_254_740_992
    assert OdgnEcs.get(reopened, max64, "nums")["i"] == 9_223_372_036_854_775_807
    assert OdgnEcs.get(reopened, min64, "nums")["i"] == -9_223_372_036_854_775_808

    # REAL values stored in int or eid columns are refused with :invalid_value
    for bad_eid <- [real_frac, real_legacy, real_huge, real_eid] do
      err = assert_raise Error, fn -> OdgnEcs.get(reopened, bad_eid, "nums") end
      assert err.kind == :invalid_value
    end

    # Snapshot converts the read error into {:error, %OdgnEcs.Error{kind: :invalid_value}}
    assert {:error, %Error{kind: :invalid_value}} = OdgnEcs.snapshot(reopened)

    # Migration converts the read error into {:error, %OdgnEdl.Error{kind: :ecs}} and rolls back
    edl_path = Path.join(Path.dirname(path), "migrate.db")
    {:ok, w} = OdgnEcs.open(edl_path)
    {:ok, w} = OdgnEcs.define(w, @nums)
    {:ok, w} = OdgnEdl.build(w, "entity ok { nums { i: 1 } }\nentity a { nums { i: 5 } }")
    a_eid = OdgnEdl.entity_named(w, "a")
    SQL.exec!(OdgnEcs.SQLite.conn!(w), "UPDATE c_nums SET i = 1e20 WHERE eid = #{a_eid}")

    assert {:error, %OdgnEdl.Error{kind: :ecs}} =
             OdgnEdl.migrate(w, "entity ok { nums { i: 2 } }\nentity a { nums { i: 6 } }")

    assert OdgnEcs.get(w, OdgnEdl.entity_named(w, "ok"), "nums")["i"] == 1
    :ok = OdgnEcs.close(w)
    :ok = OdgnEcs.close(reopened)
  end
end
