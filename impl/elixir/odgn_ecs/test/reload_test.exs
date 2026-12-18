defmodule OdgnEcs.ReloadTest do
  use ExUnit.Case, async: true
  @moduletag :tmp_dir
  alias OdgnEcs.Reload
  alias OdgnEcsEngine.{Tables, Timers}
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

        assert {:applied, next, %{ids: %{"gate" => 1}}} = Reload.apply(session, plan)
        assert next.composition == plan.composition
        assert OdgnEdl.Record.edl_value_maps(world, 1) == %{"p" => %{"x" => 12}}
        assert OdgnEcs.take_changes(world) == []
        assert {:stale, _} = Reload.apply(session, plan)
      end)
    end
  end

  test "successful Reload leaves clocks, schedules and queued input for the Host" do
    OdgnEcs.Corpus.with_world("memory", fn world ->
      {:ok, original} = OdgnEdl.compose(@source)
      {:ok, world} = OdgnEdl.build(world, original)
      session = Reload.new(world, composition: original)
      :ok = Tables.ensure(world)
      {:ready, plan} = Reload.preflight(session, %{edl: "entity gate {p {x:17}}"})
      :ok = Tables.put_world_time(world, 42)
      :ok = OdgnEcs.record_system_run(world, "pulse", 40)

      :ok =
        Timers.schedule(world, %{
          owner: 1,
          script: "host",
          name: "ring",
          message: "bell",
          at: 50000
        })

      timers = Timers.owned_by(world, 1)
      Tables.insert_waiting(world, 1, "open gate")
      assert {:applied, _, _} = Reload.apply(session, plan)
      assert Tables.world_time(world) == 42
      assert OdgnEcs.system_runs(world)["pulse"] == 40
      assert Timers.owned_by(world, 1) == timers
      assert Tables.take_waiting(world) == [%{actor: 1, input: "open gate"}]
      assert Tables.take_waiting(world) == []
    end)
  end

  test "busy precedes source parsing in transactions, Systems and Steps" do
    OdgnEcs.Corpus.with_world("memory", fn world ->
      {:ok, original} = OdgnEdl.compose(@source)
      {:ok, world} = OdgnEdl.build(world, original)
      session = Reload.new(world, composition: original)
      {:ready, plan} = Reload.preflight(session, %{})

      check = fn ->
        assert {:busy, []} = Reload.preflight(session, %{edl: "bad syntax"})
        assert {:busy, []} = Reload.apply(session, plan)
      end

      :ok = OdgnEcs.savepoint(world, "host")
      check.()
      :ok = OdgnEcs.rollback_to(world, "host")
      system = %OdgnEcs.System{name: "check", every: 1, run: fn _, _ -> check.() end}
      assert {:busy, []} = OdgnEcs.System.run(world, system, 1, nil)
      engine = OdgnEcsEngine.new(world, on_step: fn _ -> check.() end)
      assert {{:ok, _}, _} = OdgnEcsEngine.step(engine, fn _ -> check.() end)
      assert {:applied, _, %{noop: true}} = Reload.apply(session, plan)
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
      unsupported = Reload.new(world, composition: original, adapter: %{})

      assert {:restart_required, [%{kind: :unsupported_adapter}]} =
               Reload.preflight(unsupported, %{})

      plain = Reload.new(world, composition: original)

      assert {:ready, %{entities: [row]} = plan} =
               Reload.preflight(plain, %{
                 edl:
                   "def stamp { at: timestamp default current_timestamp }\nentity gate { stamp {} }"
               })

      assert row.components["stamp"]["at"] =~ ~r/\.\d{3}Z$/
      refute OdgnEcs.component(world, "stamp")
      Process.sleep(10)
      assert {:applied, next, _} = Reload.apply(plain, plan)
      assert OdgnEcs.get(world, 1, "stamp") == row.components["stamp"]
      assert OdgnEdl.Record.edl_value_maps(world, 1) == row.components
      assert {:ready, again} = Reload.preflight(next, %{})
      assert {:applied, _, %{noop: true}} = Reload.apply(next, again)
    end)
  end

  test "a no-op supersedes all copies, a rename preserves lifetime and ID reuse invalidates a plan" do
    OdgnEcs.Corpus.with_world("memory", fn world ->
      {:ok, original} = OdgnEdl.compose(@source)
      {:ok, world} = OdgnEdl.build(world, original)
      session = Reload.new(world, composition: original)
      other = Reload.new(world, composition: original)
      {:ready, plan} = Reload.preflight(session, %{})
      {:ready, second} = Reload.preflight(session, %{})
      {:ready, third} = Reload.preflight(other, %{})
      assert {:stale, _} = Reload.apply(other, plan)
      assert {:stale, _} = Reload.apply(session, %{plan | entities: []})
      copy = Map.new(plan)
      assert {:applied, next, %{noop: true}} = Reload.apply(session, plan)
      assert {:stale, _} = Reload.apply(session, copy)
      assert {:stale, _} = Reload.apply(session, second)
      assert {:stale, _} = Reload.apply(other, third)
      life = OdgnEcs.entity_generation(world, 1)
      {:ready, rename} = Reload.preflight(next, %{edl: "entity door was gate {p {x:10}}"})
      assert {:applied, next, _} = Reload.apply(next, rename)
      assert life == OdgnEcs.entity_generation(world, 1)
      {:ok, id} = OdgnEcs.create(world)

      {:ready, pending} =
        Reload.preflight(next, %{edl: "def link {to: eid} entity door {link {to:2}}"})

      :ok = OdgnEcs.delete(world, id)
      :ok = OdgnEcs.restore_entity(world, id)
      assert {:stale, _} = Reload.apply(next, pending)
    end)
  end

  test "an approved edit cannot run after another Writer takes authority" do
    OdgnEcs.Corpus.with_world("mnesia", fn world ->
      {:ok, original} = OdgnEdl.compose(@source)
      {:ok, world} = OdgnEdl.build(world, original)
      session = Reload.new(world, composition: original)
      {:ready, plan} = Reload.preflight(session, %{edl: "entity gate {p {x:15}}"})

      table = world.state.table
      key = {OdgnEcs.world_id(world), :meta}

      {:atomic, :ok} =
        :mnesia.transaction(fn ->
          [{^table, ^key, meta}] = :mnesia.read(table, key, :write)
          :mnesia.write({table, key, %{meta | writer_generation: meta.writer_generation + 1}})
        end)

      assert {:stale, %OdgnEcs.Error{kind: :stale_writer}} = Reload.apply(session, plan)
      assert OdgnEcs.get(world, 1, "p") == %{"x" => 10}
    end)
  end

  @candidate %{edl: "def tag {} entity gate {p {x:17}} entity extra {tag {}}"}

  defp faulty_session(fault) do
    {:ok, world} = OdgnEcs.open(backend: OdgnEcs.PortableBackend)
    {:ok, original} = OdgnEdl.compose(@source)
    {:ok, world} = OdgnEdl.build(world, original)
    on_exit(fn -> OdgnEcs.close(world) end)
    world = %{world | state: Map.put(world.state, :fault, fault)}
    Reload.new(world, composition: original)
  end

  test "a failed write rolls back schema, history and changes but spends the ID" do
    session = faulty_session(:write)
    world = session.world
    OdgnEcs.take_changes(world)
    :ok = OdgnEcs.put(world, 1, "p", %{"x" => 11})
    :ok = OdgnEcs.put(world, 1, "p", %{"x" => 10})
    {:ok, history} = OdgnEcs.Inspect.start_recording(world, previous: true)
    before = world.backend.peek_changes(world.state)
    assert before != []
    {:ready, plan} = Reload.preflight(session, @candidate)
    assert {:failed, _} = Reload.apply(session, plan)
    assert world.backend.peek_changes(world.state) == before
    assert %{records: []} = OdgnEcs.Recording.read(history)
    assert OdgnEcs.get(world, 1, "p") == %{"x" => 10}
    assert OdgnEdl.Record.edl_value_maps(world, 1) == %{"p" => %{"x" => 10}}
    assert OdgnEdl.Record.live_definition_names(world) == %{"gate" => 1}
    refute OdgnEcs.component(world, "tag")

    assert {:ready, retry} =
             Reload.preflight(session, %{edl: "entity gate {p {x:17}} entity extra {}"})

    assert {:applied, _, %{ids: %{"extra" => 3}}} = Reload.apply(session, retry)

    assert %{
             records: [
               %{
                 commit: 1,
                 component: "p",
                 kind: :changed,
                 previous: %{data: %{"x" => 10}},
                 data: %{"x" => 17}
               },
               %{commit: 1, component: "edl_definition", kind: :added}
             ]
           } = OdgnEcs.Recording.read(history)
  end

  for operation <- [:commit, :rollback] do
    test "lost #{operation} acknowledgement stops play" do
      session = faulty_session(unquote(operation))
      engine = OdgnEcsEngine.new(session.world)
      {:ready, plan} = Reload.preflight(session, @candidate)
      assert {:recovery_required, _} = Reload.apply(session, plan)
      assert OdgnEcsEngine.stopped?(engine)

      assert OdgnEcs.get(session.world, 1, "p")["x"] ==
               if(unquote(operation) == :commit, do: 17, else: 10)

      assert {:recovery_required, _} = Reload.apply(session, plan)
    end
  end
end
