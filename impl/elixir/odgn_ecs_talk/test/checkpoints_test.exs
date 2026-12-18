defmodule OdgnEcsTalk.CheckpointsTest do
  use ExUnit.Case, async: true

  alias NorthTalk.{Capability, ObjectKind}
  alias OdgnEcs.{Column, Component}

  @t0 ~U[2025-01-01 00:00:00.000000Z]

  defp tag_component do
    %Component{
      name: "tag",
      columns: [%Column{name: "label", type: :string}]
    }
  end

  defp open_world(target \\ :memory) do
    {:ok, world} =
      case target do
        :memory -> OdgnEcs.open()
        path -> OdgnEcs.open(path)
      end

    Enum.reduce(OdgnEcsTalk.components() ++ [tag_component()], world, fn comp, w ->
      {:ok, w} = OdgnEcs.define(w, comp)
      w
    end)
  end

  test "save refuses inside a Pump, inside an active Segment, and with uncommitted Entity deletions" do
    world = open_world()
    {:ok, e1} = OdgnEcs.create(world)
    {:ok, _e2} = OdgnEcs.create(world)
    {:ok, results} = Agent.start_link(fn -> %{} end)

    probe = fn talk ->
      Capability.from_functions(
        "probe",
        %{
          "inPump" =>
            {[args: [], cost: 1],
             fn [], _ ->
               Agent.update(results, &Map.put(&1, :in_pump, OdgnEcsTalk.save(talk)))
               {:ok, nil}
             end},
          "inSegment" =>
            {[args: [], cost: 1, segment_bound: true],
             fn [], _ ->
               Agent.update(results, &Map.put(&1, :in_segment, OdgnEcsTalk.save(talk)))
               {:ok, nil}
             end}
        },
        coordinator: fn _ -> talk.segment_coordinator end
      )
    end

    {:ok, talk} = OdgnEcsTalk.start(world, capabilities: [probe], world_access: :none)

    :ok =
      OdgnEcsTalk.load_script(
        talk,
        "guard",
        """
        on check
          ask probe to inPump
          ask probe to inSegment
        end check
        """
      )

    :ok = OdgnEcs.begin(world)
    {:ok, _} = OdgnEcsTalk.deliver_batch(talk, [%{script: "guard", message: "check"}], @t0)
    :ok = OdgnEcs.commit(world)

    res = Agent.get(results, & &1)
    assert res.in_pump == {:error, :pump_in_progress}
    assert res.in_segment in [{:error, :pump_in_progress}, {:error, :segment_active}]

    # Uncommitted deletion of an Entity with a Handle
    :ok = OdgnEcs.begin(world)
    :ok = OdgnEcs.delete(world, e1)
    assert {:error, :uncommitted_deletions} = OdgnEcsTalk.save(talk)
    :ok = OdgnEcs.rollback(world)

    # Uncommitted deletion of a Handle-less bound Entity
    {:ok, e3} = OdgnEcs.create(world)
    :ok = OdgnEcs.begin(world)
    :ok = OdgnEcs.delete(world, e3)
    assert {:error, {:uncommitted_deletion, ^e3}} = OdgnEcsTalk.save(talk)
    :ok = OdgnEcs.rollback(world)

    # Settled state saves cleanly
    assert {:ok, cp} = OdgnEcsTalk.save(talk)
    assert cp.version == 1
    assert cp.world_id == OdgnEcs.world_id(world)

    OdgnEcsTalk.close(talk)
    OdgnEcs.close(world)
  end

  test "Store reopen + restore advances Entity ID floor past retired IDs and rejects retired ID collisions" do
    dir = Path.join(System.tmp_dir!(), "odgn_ecs_talk_cp_#{System.unique_integer([:positive])}")
    File.mkdir_p!(dir)
    db_path = Path.join(dir, "world.sqlite")

    try do
      world1 = open_world(db_path)
      {:ok, 1} = OdgnEcs.create(world1)
      {:ok, 2} = OdgnEcs.create(world1)
      {:ok, talk1} = OdgnEcsTalk.start(world1)
      # Entity 3 is created after start and never gets a Handle
      {:ok, 3} = OdgnEcs.create(world1)

      :ok = OdgnEcs.begin(world1)
      :ok = OdgnEcs.delete(world1, 2)
      :ok = OdgnEcs.delete(world1, 3)
      :ok = OdgnEcs.commit(world1)

      {:ok, cp} = OdgnEcsTalk.save(talk1)
      assert cp.bound_entities == [1]
      assert cp.retired_entities == [2, 3]
      assert cp.allocation_floor == 3

      OdgnEcsTalk.close(talk1)
      OdgnEcs.close(world1)

      # Reopen SQLite World: its fresh allocation counter starts at 1
      world2 = open_world(db_path)
      {:ok, %{talk: talk2}} = OdgnEcsTalk.restore(world2, cp)
      {:ok, e4} = OdgnEcs.create(world2)
      assert e4 == 4
      assert OdgnEcsTalk.handle(talk2, e4).id == "4"
      OdgnEcsTalk.close(talk2)
      OdgnEcs.close(world2)

      # Reopen again and explicitly re-insert retired ID 2 before restore -> refused
      world3 = open_world(db_path)
      :ok = OdgnEcs.restore_entity(world3, 2)
      assert {:error, {:retired_entity_collision, 2}} = OdgnEcsTalk.restore(world3, cp)
      OdgnEcs.close(world3)
    after
      File.rm_rf!(dir)
    end
  end

  test "mismatched world_id is refused without :map_entity, and rebuilt-World :map_entity decouples Handles" do
    world1 = open_world()
    :ok = OdgnEcs.restore_entity(world1, 42)
    :ok = OdgnEcs.restore_entity(world1, 50)
    :ok = OdgnEcs.put(world1, 42, "tag", %{"label" => "orig-42"})
    :ok = OdgnEcs.put(world1, 50, "tag", %{"label" => "orig-50"})

    prompt_cap = fn _talk ->
      Capability.from_functions("io", %{
        "prompt" =>
          {[args: ["text"], result: "text", cost: 1, mode: :suspending],
           fn [_], _ -> {:defer, make_ref()} end}
      })
    end

    {:ok, talk1} = OdgnEcsTalk.start(world1, capabilities: [prompt_cap])

    :ok =
      OdgnEcsTalk.load_entity_script(
        talk1,
        42,
        """
        on hold
          ask io to prompt "wait42" and wait
          put it into ans
          ask world to change me, "tag", {label: ans}
        end hold

        on readBoth otherId
          ask world to resolve otherId
          put it into other
          return (the label of the tag of me) & "|" & (the label of the tag of other)
        end readBoth
        """
      )

    :ok = OdgnEcs.begin(world1)
    :ok = OdgnEcs.delete(world1, 50)
    :ok = OdgnEcs.commit(world1)

    :ok = OdgnEcs.begin(world1)
    {:ok, _} = OdgnEcsTalk.deliver_batch(talk1, [%{to: 42, message: "hold"}], @t0)
    :ok = OdgnEcs.commit(world1)

    {:ok, cp} = OdgnEcsTalk.save(talk1)

    # Rebuilt World with different world_id: old 42 -> live 99, plus distinct live 42
    world2 = open_world()
    :ok = OdgnEcs.restore_entity(world2, 42)
    :ok = OdgnEcs.restore_entity(world2, 99)
    :ok = OdgnEcs.put(world2, 42, "tag", %{"label" => "new-42"})
    :ok = OdgnEcs.put(world2, 99, "tag", %{"label" => "rebuilt-99"})

    # 1. Mismatched world_id without :map_entity refused
    assert {:error, {:world_id_mismatch, _, _}} =
             OdgnEcsTalk.restore(world2, cp, capabilities: [prompt_cap])

    # 2. Missing target entity refused
    assert {:error, {:missing_mapped_entity, 42, 777}} =
             OdgnEcsTalk.restore(world2, cp,
               capabilities: [prompt_cap],
               map_entity: fn
                 42 -> 777
                 _ -> nil
               end
             )

    # 3. Retired entity mapped to live entity refused
    assert {:error, {:retired_entity_mapped_to_live, {50, 42}}} =
             OdgnEcsTalk.restore(world2, cp,
               capabilities: [prompt_cap],
               map_entity: fn
                 42 -> 99
                 50 -> 42
                 _ -> nil
               end
             )

    # 4. Valid remapping
    {:ok, restored} =
      OdgnEcsTalk.restore(world2, cp,
        capabilities: [prompt_cap],
        map_entity: fn
          42 -> 99
          _ -> nil
        end
      )

    talk2 = restored.talk
    assert OdgnEcsTalk.handle(talk2, 99).id == "42"
    assert OdgnEcsTalk.handle(talk2, 42).id != "42"

    # inspect_active_runs reports receiver.id == 99
    assert {:ok, [run]} = OdgnEcsTalk.inspect_active_runs(talk2)
    assert run.receiver.id == 99

    # Settle pending prompt and resume: updates Entity 99, leaves Entity 42 untouched
    assert [pending] = restored.pending
    :ok = OdgnEcsTalk.settle(talk2, pending.call, {:answer, "updated-99"})

    :ok = OdgnEcs.begin(world2)
    {:ok, _} = OdgnEcsTalk.pump_until_idle(talk2, @t0)
    :ok = OdgnEcs.commit(world2)

    assert OdgnEcs.get(world2, 99, "tag") == %{"label" => "updated-99"}
    assert OdgnEcs.get(world2, 42, "tag") == %{"label" => "new-42"}

    # Request on remapped Entity 99 resolving distinct Entity 42
    :ok = OdgnEcs.begin(world2)
    {:ok, req} = OdgnEcsTalk.request(talk2, 99, "readBoth", [42], @t0)
    {:ok, _} = OdgnEcsTalk.pump_until_idle(talk2, @t0)
    :ok = OdgnEcs.commit(world2)

    assert {:replied, "updated-99|new-42"} = OdgnEcsTalk.outcome(req)

    OdgnEcsTalk.close(talk1)
    OdgnEcsTalk.close(talk2)
    OdgnEcs.close(world1)
    OdgnEcs.close(world2)
  end

  test "non-injective :map_entity is refused" do
    world1 = open_world()
    {:ok, e1} = OdgnEcs.create(world1)
    {:ok, e2} = OdgnEcs.create(world1)
    {:ok, talk1} = OdgnEcsTalk.start(world1)
    {:ok, cp} = OdgnEcsTalk.save(talk1)

    world2 = open_world()
    {:ok, target} = OdgnEcs.create(world2)

    assert {:error, {:non_injective_mapping, ^target}} =
             OdgnEcsTalk.restore(world2, cp,
               map_entity: fn
                 id when id in [e1, e2] -> target
                 _ -> nil
               end
             )

    OdgnEcsTalk.close(talk1)
    OdgnEcs.close(world1)
    OdgnEcs.close(world2)
  end

  test "custom :object_kinds + :resolve, :atom_sources copy error, and ephemeral delivery(call)" do
    world = open_world()

    {:ok, world, _} =
      OdgnEdl.load(world, """
      atom base {}
      atom left : base {}
      atom right : base {}
      entity a : left {}
      """)

    channel_kind =
      ObjectKind.new("channel",
        props: %{
          "label" => [get_cost: 1, get: fn label -> {:ok, label} end]
        }
      )

    {:ok, seen_hosts} = Agent.start_link(fn -> [] end)

    probe_cap = fn talk ->
      Capability.from_functions("probe", %{
        "checkHost" =>
          {[args: [], cost: 1],
           fn [], call ->
             host =
               case OdgnEcsTalk.delivery(talk, call) do
                 %{host: h} -> h
                 nil -> nil
               end

             Agent.update(seen_hosts, &(&1 ++ [host]))
             {:ok, nil}
           end},
        "waitHere" =>
          {[args: [], result: "text", cost: 1, mode: :suspending],
           fn [], _ -> {:defer, make_ref()} end}
      })
    end

    {:ok, talk1} = OdgnEcsTalk.start(world, capabilities: [probe_cap])
    :ok = NorthTalk.define_object_kind!(talk1.owner, channel_kind)
    chan1 = NorthTalk.object!(talk1.group, channel_kind, "chan-1", "alpha")

    base_src = """
    on ping
      return "from-base"
    end ping
    """

    left_src = """
    on ping
      pass ping
    end ping
    """

    :ok = OdgnEcsTalk.load_atom_script(talk1, "base", base_src)
    :ok = OdgnEcsTalk.load_atom_script(talk1, "left", left_src)
    :ok = OdgnEcsTalk.load_atom_script(talk1, "right", left_src)

    :ok =
      OdgnEcsTalk.load_script(
        talk1,
        "chan_script",
        """
        on run
          ask probe to checkHost
          ask probe to waitHere and wait
          ask probe to checkHost
          return the label of me
        end run
        """,
        owner: chan1
      )

    :ok = OdgnEcs.begin(world)
    {:ok, _} = OdgnEcsTalk.deliver_to(talk1, chan1, "run", [], host: "corr-123")
    {:ok, _} = OdgnEcsTalk.pump_until_idle(talk1, @t0)
    :ok = OdgnEcs.commit(world)

    assert Agent.get(seen_hosts, & &1) == ["corr-123"]

    {:ok, cp} = OdgnEcsTalk.save(talk1)

    resolve_custom = fn
      "channel", "chan-1" -> {:ok, "alpha-rebound"}
      _, _ -> :error
    end

    # Restore without :atom_sources -> ephemeral delivery(call) is nil after restore
    {:ok, restored1} =
      OdgnEcsTalk.restore(world, cp,
        capabilities: [probe_cap],
        object_kinds: [channel_kind],
        resolve: resolve_custom
      )

    assert [pending] = restored1.pending
    :ok = OdgnEcsTalk.settle(restored1.talk, pending.call, {:answer, "ok"})
    :ok = OdgnEcs.begin(world)
    {:ok, _} = OdgnEcsTalk.pump_until_idle(restored1.talk, @t0)
    :ok = OdgnEcs.commit(world)

    assert Agent.get(seen_hosts, & &1) == ["corr-123", nil]

    # Add entity with lineage [left, right] requiring a new `left@left right base` copy
    {:ok, world, _} =
      OdgnEdl.migrate(world, """
      atom base {}
      atom left : base {}
      atom right : base {}
      entity a : left {}
      entity combo : left right {}
      """)

    combo_eid = OdgnEdl.entity_named(world, "combo")

    assert_raise ArgumentError, ~r/atom_sources/, fn ->
      OdgnEcsTalk.handle(restored1.talk, combo_eid)
    end

    # Restore WITH :atom_sources -> handle(combo_eid) succeeds and climbs to base
    {:ok, restored2} =
      OdgnEcsTalk.restore(world, cp,
        atom_sources: %{"base" => base_src, "left" => left_src, "right" => left_src},
        capabilities: [probe_cap],
        object_kinds: [channel_kind],
        resolve: resolve_custom
      )

    assert [pending2] = restored2.pending
    :ok = OdgnEcsTalk.settle(restored2.talk, pending2.call, {:answer, "ok"})
    :ok = OdgnEcs.begin(world)
    {:ok, req} = OdgnEcsTalk.request(restored2.talk, combo_eid, "ping", [], @t0)
    {:ok, _} = OdgnEcsTalk.pump_until_idle(restored2.talk, @t0)
    :ok = OdgnEcs.commit(world)

    assert {:replied, "from-base"} = OdgnEcsTalk.outcome(req)

    OdgnEcsTalk.close(talk1)
    OdgnEcsTalk.close(restored1.talk)
    OdgnEcsTalk.close(restored2.talk)
    OdgnEcs.close(world)
  end

  test "latched stopped adapter refuses save, settle, and pump" do
    world = open_world()

    prompt_cap = fn _talk ->
      Capability.from_functions("io", %{
        "prompt" =>
          {[args: ["text"], result: "text", cost: 1, mode: :suspending],
           fn [_], _ -> {:defer, make_ref()} end}
      })
    end

    {:ok, talk1} = OdgnEcsTalk.start(world, capabilities: [prompt_cap], world_access: :none)

    :ok =
      OdgnEcsTalk.load_script(
        talk1,
        "waiter",
        """
        on go
          ask io to prompt "p1" and wait
        end go
        """
      )

    :ok = OdgnEcs.begin(world)
    {:ok, _} = OdgnEcsTalk.deliver_script(talk1, "waiter", "go")
    {:ok, _} = OdgnEcsTalk.pump_until_idle(talk1, @t0)
    :ok = OdgnEcs.commit(world)

    {:ok, cp} = OdgnEcsTalk.save(talk1)
    refute OdgnEcsTalk.stopped?(talk1)
    :ok = OdgnEcsTalk.stop(talk1, :budget_exhausted)
    assert OdgnEcsTalk.stopped?(talk1)
    assert {:error, {:stopped, :budget_exhausted}} = OdgnEcsTalk.save(talk1)
    assert {:error, {:stopped, :budget_exhausted}} = OdgnEcsTalk.pump(talk1, @t0)

    {:ok, restored} =
      OdgnEcsTalk.restore(world, cp, capabilities: [prompt_cap], world_access: :none)

    [pending] = restored.pending
    :ok = OdgnEcsTalk.stop(restored.talk, :fault)

    assert {:error, {:stopped, :fault}} =
             OdgnEcsTalk.settle(restored.talk, pending.call, {:answer, "ok"})

    assert {:error, {:stopped, :fault}} = OdgnEcsTalk.save(restored.talk)

    OdgnEcsTalk.close(talk1)
    OdgnEcsTalk.close(restored.talk)
    OdgnEcs.close(world)
  end

  test "changed Script with queued mailbox message refuses under :allow_loss false and preserves mailbox when :keep_mailbox + :allow_loss are true" do
    world = open_world()
    {:ok, logged} = Agent.start_link(fn -> [] end)

    prompt_cap = fn _talk ->
      Capability.from_functions("io", %{
        "prompt" =>
          {[args: ["text"], result: "text", cost: 1, mode: :suspending],
           fn [_], _ -> {:defer, make_ref()} end}
      })
    end

    log_cap = fn _talk ->
      Capability.from_functions("log", %{
        "add" =>
          {[args: ["text"], cost: 1, mode: :fire_and_forget],
           fn [msg], _ ->
             Agent.update(logged, &(&1 ++ [msg]))
             :noreply
           end}
      })
    end

    {:ok, talk1} =
      OdgnEcsTalk.start(world, capabilities: [prompt_cap, log_cap], world_access: :none)

    :ok =
      OdgnEcsTalk.load_script(
        talk1,
        "queued",
        """
        on block
          ask io to prompt "hold" and wait
        end block

        on ping
          tell log to add "v1"
        end ping
        """
      )

    :ok = OdgnEcs.begin(world)
    {:ok, _} = OdgnEcsTalk.deliver_script(talk1, "queued", "block")
    {:ok, _} = OdgnEcsTalk.pump_until_idle(talk1, @t0)
    :ok = OdgnEcs.commit(world)
    {:ok, _} = OdgnEcsTalk.deliver_script(talk1, "queued", "ping")

    {:ok, cp} = OdgnEcsTalk.save(talk1)

    v2 = """
    on block
      ask io to prompt "hold" and wait
    end block

    on ping
      tell log to add "v2"
    end ping
    """

    # keep_mailbox: false + allow_loss: false -> refused
    assert {:error, {:script_active_work, "queued"}} =
             OdgnEcsTalk.restore(world, cp,
               allow_loss: false,
               capabilities: [prompt_cap, log_cap],
               keep_mailbox: false,
               mismatch: :reload_changed,
               scripts: %{"queued" => v2},
               world_access: :none
             )

    # Unknown candidate Script refused
    assert {:error, {:unknown_script, "missing"}} =
             OdgnEcsTalk.restore(world, cp,
               capabilities: [prompt_cap, log_cap],
               mismatch: :reload_changed,
               scripts: %{"missing" => v2},
               world_access: :none
             )

    # keep_mailbox: true + allow_loss: true -> reloads `queued` and delivers the kept mailbox message to v2
    {:ok, restored} =
      OdgnEcsTalk.restore(world, cp,
        allow_loss: true,
        capabilities: [prompt_cap, log_cap],
        keep_mailbox: true,
        mismatch: :reload_changed,
        scripts: %{"queued" => v2},
        world_access: :none
      )

    assert restored.reloaded == ["queued"]
    :ok = OdgnEcs.begin(world)
    {:ok, _} = OdgnEcsTalk.pump_until_idle(restored.talk, @t0)
    :ok = OdgnEcs.commit(world)
    assert Agent.get(logged, & &1) == ["v2"]

    OdgnEcsTalk.close(talk1)
    OdgnEcsTalk.close(restored.talk)
    OdgnEcs.close(world)
  end
end
