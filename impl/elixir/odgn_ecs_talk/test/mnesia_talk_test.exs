defmodule OdgnEcsTalk.MnesiaTalkTest do
  use ExUnit.Case, async: false

  alias OdgnEcs.{Column, Component, Mnesia}
  alias OdgnEcsEngine.Delivery

  @stats %Component{
    name: "stats",
    columns: [%Column{name: "hp", type: :int, default: 10}]
  }

  defp open_mnesia_world(edl) do
    {:ok, world} = OdgnEcs.open(backend: Mnesia)

    world =
      Enum.reduce(OdgnEcsTalk.components() ++ [@stats], world, fn c, w ->
        {:ok, w} = OdgnEcs.define(w, c)
        w
      end)

    {:ok, world, _} = OdgnEdl.load(world, edl)
    world
  end

  test "Script inspection checks Writer authority before validating pages" do
    world = open_mnesia_world("entity hero {}")
    wid = OdgnEcs.world_id(world)
    {:ok, talk} = OdgnEcsTalk.start(world)
    :ok = OdgnEcs.begin(world)

    {:atomic, :ok} =
      :mnesia.transaction(fn ->
        :mnesia.write({:odgn_ecs_mnesia, {wid, :meta}, %{format: 1, writer_generation: 2}})
      end)

    assert {:error, :busy} = OdgnEcsTalk.inspect_active_runs(talk, limit: -1)
    :ok = OdgnEcs.rollback(world)

    assert {:error, %OdgnEcs.Error{kind: :stale_writer}} =
             OdgnEcsTalk.inspect_scripts(talk, limit: -1)

    assert {:error, %OdgnEcs.Error{kind: :stale_writer}} =
             OdgnEcsTalk.inspect_active_runs(talk, limit: -1)

    :ok = OdgnEcsTalk.close(talk)
    :ok = OdgnEcs.close(world)
    :ok = Mnesia.delete_world(wid)
  end

  test "forced Mnesia transaction retry executes a NorthTalk Script exactly once" do
    world = open_mnesia_world("entity hero { stats { hp: 10 } }")
    wid = OdgnEcs.world_id(world)
    hero = OdgnEdl.entity_named(world, "hero")

    show_runs = :counters.new(1, [])

    {:ok, talk} =
      OdgnEcsTalk.start(world,
        on_show: fn _eid, _text -> :counters.add(show_runs, 1, 1) end,
        capabilities: [&OdgnEcsTalk.Timers.capability/1]
      )

    :ok =
      OdgnEcsTalk.load_entity_script(talk, hero, """
      on heal
        change the target, "stats", {hp: 15}
        show the target, "healed"
      end heal
      """)

    parent = self()
    restarts_before = :mnesia.system_info(:transaction_restarts)
    blocker_ref = :ets.new(:talk_blocker_ref, [:set, :public])

    engine =
      OdgnEcsEngine.new(world, talk,
        output: fn ->
          blocker =
            Task.async(fn ->
              :mnesia.transaction(fn ->
                [{:odgn_ecs_mnesia, {^wid, :meta}, _}] =
                  :mnesia.wread({:odgn_ecs_mnesia, {wid, :meta}})

                send(parent, :lock_held)
                wait_for_restart(restarts_before, 400)
                :ok
              end)
            end)

          :ets.insert(blocker_ref, {:task, blocker})
          assert_receive :lock_held
          :ok
        end
      )

    {{:ok, _out}, _engine} =
      OdgnEcsEngine.step(
        engine,
        [%Delivery{to: hero, message: "heal"}],
        at: 100,
        idempotency_key: "script-retry-1"
      )

    [{:task, blocker}] = :ets.lookup(blocker_ref, :task)
    :ets.delete(blocker_ref)
    assert {:atomic, :ok} = Task.await(blocker)
    assert :mnesia.system_info(:transaction_restarts) > restarts_before
    assert :counters.get(show_runs, 1) == 1
    assert OdgnEcs.get(world, hero, "stats") == %{"hp" => 15}

    :ok = OdgnEcs.close(world)
    :ok = Mnesia.delete_world(wid)
  end

  defp wait_for_restart(_before, 0), do: :ok

  defp wait_for_restart(before, remaining) do
    if :mnesia.system_info(:transaction_restarts) > before do
      :ok
    else
      Process.sleep(5)
      wait_for_restart(before, remaining - 1)
    end
  end

  test "Segment rollback discards failed Script writes while preserving earlier Step work on Mnesia" do
    world = open_mnesia_world("entity hero { stats { hp: 10 } }")
    wid = OdgnEcs.world_id(world)
    hero = OdgnEdl.entity_named(world, "hero")

    :ok = OdgnEcs.define_collection(world, "shown", :int)
    seq = :atomics.new(1, [])

    {:ok, talk} =
      OdgnEcsTalk.start(world,
        on_show: fn _eid, text ->
          key = :atomics.add_get(seq, 1, 1)
          :ok = OdgnEcs.host_put(world, "shown", key, text)
        end,
        limits: [fuel_per_run: 5_000],
        capabilities: [&OdgnEcsTalk.Timers.capability/1]
      )

    :ok =
      OdgnEcsTalk.load_entity_script(talk, hero, """
      on ok_step
        change the target, "stats", {hp: 20}
        show the target, "kept"
      end ok_step

      on crack
        change the target, "stats", {hp: 99}
        show the target, "rolled back"
        repeat forever
        end repeat
      end crack
      """)

    engine = OdgnEcsEngine.new(world, talk)

    {{:ok, _}, _engine} =
      OdgnEcsEngine.step(
        engine,
        [%Delivery{to: hero, message: "ok_step"}, %Delivery{to: hero, message: "crack"}],
        at: 100
      )

    :ok = OdgnEcs.close(world)

    {:ok, reopened} = OdgnEcs.open(backend: Mnesia, world_id: wid)
    assert OdgnEcs.get(reopened, hero, "stats") == %{"hp" => 20}
    assert {:ok, [{_, "kept"}]} = OdgnEcs.host_scan(reopened, "shown")

    :ok = OdgnEcs.close(reopened)
    :ok = Mnesia.delete_world(wid)
  end

  test "Waiting inputs committed by a NorthTalk Request survive Mnesia reopen and report abandoned once" do
    world = open_mnesia_world("entity npc { stats { hp: 10 } }")
    wid = OdgnEcs.world_id(world)
    npc = OdgnEdl.entity_named(world, "npc")

    {:ok, talk} =
      OdgnEcsTalk.start(world,
        capabilities: [&OdgnEcsTalk.Timers.capability/1]
      )

    :ok =
      OdgnEcsTalk.load_entity_script(talk, npc, """
      on slow_reply
        wait 2 s
        return "done"
      end slow_reply
      """)

    engine = OdgnEcsEngine.new(world, talk)

    {{:ok, out}, _engine} =
      OdgnEcsEngine.step(
        engine,
        fn step ->
          OdgnEcsEngine.ask(
            step,
            %Delivery{to: npc, message: "slow_reply", asks: :request},
            %{actor: npc, input: "slow_reply"},
            fn _s, _o -> :ok end
          )
        end,
        at: 100
      )

    assert out.result == :waiting
    :ok = OdgnEcs.close(world)

    {:ok, reopened} = OdgnEcs.open(backend: Mnesia, world_id: wid)
    assert OdgnEcsEngine.Tables.take_waiting(reopened) == [%{actor: npc, input: "slow_reply"}]
    assert OdgnEcsEngine.Tables.take_waiting(reopened) == []

    :ok = OdgnEcs.close(reopened)
    :ok = Mnesia.delete_world(wid)
  end
end
