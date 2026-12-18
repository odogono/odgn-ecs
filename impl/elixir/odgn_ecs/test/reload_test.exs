defmodule OdgnEcs.ReloadTest do
  use ExUnit.Case, async: true
  @moduletag :tmp_dir
  alias OdgnEcs.Reload
  @source "def p { x: int }\nentity gate { p { x: 10 } }"

  for backend <- OdgnEcs.CorpusBackends.names() do
    test "Preflight preserves live data, authored history and pending observations on #{backend}",
         %{tmp_dir: dir} do
      OdgnEcs.Corpus.with_world(unquote(backend), fn world ->
        {:ok, original} = OdgnEdl.compose(@source)
        {:ok, world} = OdgnEdl.build(world, original)
        session = Reload.new(world, composition: original)
        OdgnEcs.take_changes(world)
        :ok = OdgnEcs.put(world, 1, "p", %{"x" => 12})
        file = Path.join(dir, "edit.edl")
        File.write!(file, "override gate { p { x: 15 } }")

        candidate = %{
          edl: @source <> "\ninclude 'edit.edl'",
          options: [path: Path.join(dir, "main.edl")]
        }

        assert {:conflict, [d]} = Reload.preflight(session, candidate)
        assert d.source == file
        assert d.path == ["p", "x"]
        assert d.provenance.winner.kind == :override
        assert [%{line: 2}] = d.related
        assert %{baseline: %{value: 10}, live: %{value: 12}, candidate: %{value: 15}} = d.values
        File.write!(file, "override gate { p { x: 12 } }")
        assert {:ready, plan} = Reload.preflight(session, candidate)
        File.rm!(file)

        assert [%{components: %{"p" => %{"x" => 12}}, changes: [%{action: :agree}]}] =
                 plan.entities

        assert OdgnEdl.Record.hash(world) == original.hash
        assert OdgnEdl.Record.edl_value_maps(world, 1) == %{"p" => %{"x" => 10}}
        assert [{1, "p", :changed, %{"x" => 12}}] = OdgnEcs.take_changes(world)

        assert {:ready, %{entities: [%{changes: [%{action: :preserve}]}]}} =
                 Reload.preflight(session, %{})
      end)
    end
  end

  test "busy precedes source parsing in transactions, Systems and Steps" do
    OdgnEcs.Corpus.with_world("memory", fn world ->
      {:ok, original} = OdgnEdl.compose(@source)
      {:ok, world} = OdgnEdl.build(world, original)
      session = Reload.new(world, composition: original)
      check = fn -> assert {:busy, []} = Reload.preflight(session, %{edl: "bad syntax"}) end
      :ok = OdgnEcs.savepoint(world, "host")
      check.()
      :ok = OdgnEcs.rollback_to(world, "host")
      system = %OdgnEcs.System{name: "check", every: 1, run: fn _, _ -> check.() end}
      assert {:busy, []} = OdgnEcs.System.run(world, system, 1, nil)
      engine = OdgnEcsEngine.new(world, on_step: fn _ -> check.() end)
      assert {{:ok, _}, _} = OdgnEcsEngine.step(engine, fn _ -> check.() end)
      assert {:ready, _} = Reload.preflight(session, %{})
    end)
  end

  test "source evidence, Script compatibility and frozen UTC defaults" do
    OdgnEcs.Corpus.with_world("memory", fn world ->
      {:ok, original} = OdgnEdl.compose(@source)
      {:ok, world} = OdgnEdl.build(world, original)
      {:ok, other} = OdgnEdl.compose("entity other {}")
      assert {:restart_required, _} = Reload.preflight(Reload.new(world, composition: other), %{})

      session =
        Reload.new(world, composition: original, script_sources: %{"gate.talk" => "before"})

      assert {:restart_required, _} =
               Reload.preflight(session, %{scripts: %{"gate.talk" => "after"}})

      assert {:restart_required, _} =
               Reload.preflight(session, %{edl: "atom parent {} entity gate: parent {}"})

      assert {:ready, _} = Reload.preflight(session, %{edl: "entity gate {p {x:2}}"})
      plain = Reload.new(world, composition: original)

      assert {:ready, %{entities: [row]}} =
               Reload.preflight(plain, %{
                 edl:
                   "def stamp { at: timestamp default current_timestamp }\nentity gate { stamp {} }"
               })

      assert row.components["stamp"]["at"] =~ ~r/\.\d{3}Z$/
      refute OdgnEcs.component(world, "stamp")
    end)
  end
end
