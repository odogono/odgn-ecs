defmodule OdgnEcs.MnesiaTest do
  use ExUnit.Case, async: false

  alias OdgnEcs.{Column, Component, Error, Mnesia, MnesiaTestEnv, System}

  @pos %Component{
    name: "pos",
    columns: [
      %Column{name: "x", type: :int, default: 0},
      %Column{name: "y", type: :int, default: 0}
    ]
  }

  @wallet %Component{
    name: "wallet",
    columns: [%Column{name: "gold", type: :int, default: 0}]
  }

  defp ensure_default_mnesia! do
    dir = MnesiaTestEnv.dir()

    if :mnesia.system_info(:is_running) != :yes or
         :mnesia.table_info(:schema, :storage_type) != :disc_copies do
      _ = :mnesia.stop()
      Application.put_env(:mnesia, :dir, String.to_charlist(dir))
      :ok = :mnesia.start()
    end

    :ok = Mnesia.ensure_tables()
    :ok = Mnesia.ensure_tables(table: :odgn_ecs_mnesia_transfer_dest)
  end

  defp restart_mnesia! do
    :stopped = :mnesia.stop()
    :ok = :mnesia.start()
    :ok = :mnesia.wait_for_tables([:odgn_ecs_mnesia], 5_000)
  end

  setup do
    ensure_default_mnesia!()
    on_exit(fn -> ensure_default_mnesia!() end)
    :ok
  end

  # -- Host control, durability & options -------------------------------------

  test "refuses Mnesia opens when Mnesia is stopped while ordinary memory opens still work" do
    :stopped = :mnesia.stop()

    assert :mnesia.system_info(:is_running) == :no
    assert {:error, %Error{kind: :unavailable_backend}} = OdgnEcs.open(backend: Mnesia)
    assert {:error, %Error{kind: :unavailable_backend}} = Mnesia.ensure_tables()
    assert {:error, %Error{kind: :unavailable_backend}} = Mnesia.list_worlds()
    assert :mnesia.system_info(:is_running) == :no

    # Ordinary memory opens remain completely independent of Mnesia startup
    {:ok, mem} = OdgnEcs.open()
    {:ok, mem} = OdgnEcs.define(mem, @pos)
    {:ok, eid} = OdgnEcs.create(mem)
    :ok = OdgnEcs.put(mem, eid, "pos", %{"x" => 3, "y" => 4})
    assert OdgnEcs.get(mem, eid, "pos") == %{"x" => 3, "y" => 4}
    :ok = OdgnEcs.close(mem)
    assert :mnesia.system_info(:is_running) == :no
  end

  @tag :tmp_dir
  test "defaults to disc_copies without silently falling back to RAM on a RAM-only schema", %{
    tmp_dir: dir
  } do
    :stopped = :mnesia.stop()
    Application.put_env(:mnesia, :dir, String.to_charlist(Path.join(dir, "ram_only")))
    # Start Mnesia WITHOUT :mnesia.create_schema([node()]) -> RAM-only schema
    :ok = :mnesia.start()

    assert {:error, %Error{kind: :mnesia}} = OdgnEcs.open(backend: Mnesia)

    # Explicit RAM-only opt-in succeeds
    {:ok, world} = OdgnEcs.open(backend: Mnesia, storage: :ram_copies)
    {:ok, world} = OdgnEcs.define(world, @pos)
    {:ok, eid} = OdgnEcs.create(world)
    :ok = OdgnEcs.put(world, eid, "pos", %{"x" => 7, "y" => 8})
    assert OdgnEcs.get(world, eid, "pos") == %{"x" => 7, "y" => 8}
    :ok = OdgnEcs.close(world)
  end

  test "rejects mismatched storage type, positional paths, :exclusive, and bad options" do
    assert {:error, %Error{kind: :mnesia}} =
             OdgnEcs.open(backend: Mnesia, storage: :ram_copies)

    assert {:error, %Error{kind: :unavailable_backend}} =
             OdgnEcs.open("world.db", backend: Mnesia)

    assert {:error, %Error{kind: :unavailable_backend}} =
             OdgnEcs.open(backend: Mnesia, exclusive: true)

    assert {:error, %Error{kind: :invalid_value}} =
             OdgnEcs.open(backend: Mnesia, storage: :disc_only_copies)

    assert {:error, %Error{kind: :invalid_value}} =
             OdgnEcs.open(backend: Mnesia, table: "not_an_atom")

    assert {:error, %Error{kind: :invalid_value}} =
             OdgnEcs.open(backend: Mnesia, world_id: "not-a-uuid")
  end

  test "rejects newer or invalid Mnesia format version in persisted metadata" do
    {:ok, world} = OdgnEcs.open(backend: Mnesia)
    wid = OdgnEcs.world_id(world)
    :ok = OdgnEcs.close(world)

    {:atomic, :ok} =
      :mnesia.transaction(fn ->
        :mnesia.write({:odgn_ecs_mnesia, {wid, :meta}, %{format: 99, writer_generation: 1}})
      end)

    assert {:error, %Error{kind: :newer_format}} =
             OdgnEcs.open(backend: Mnesia, world_id: wid)

    {:atomic, :ok} =
      :mnesia.transaction(fn ->
        :mnesia.write({:odgn_ecs_mnesia, {wid, :meta}, %{format: 0, writer_generation: 1}})
      end)

    assert {:error, %Error{kind: :invalid_format}} =
             OdgnEcs.open(backend: Mnesia, world_id: wid)

    :ok = Mnesia.delete_world(wid)
  end

  # -- Isolation, single Writer & helpers -------------------------------------

  test "isolates Worlds by World ID in the same Mnesia table and supports helpers" do
    {:ok, a} = OdgnEcs.open(backend: Mnesia)
    {:ok, b} = OdgnEcs.open(backend: Mnesia)
    id_a = OdgnEcs.world_id(a)
    id_b = OdgnEcs.world_id(b)
    refute id_a == id_b

    assert {:ok, true} = Mnesia.world_exists?(id_a)
    assert {:ok, true} = Mnesia.world_exists?(id_b)
    {:ok, listed} = Mnesia.list_worlds()
    assert id_a in listed
    assert id_b in listed

    {:ok, a} = OdgnEcs.define(a, @pos)
    {:ok, b} = OdgnEcs.define(b, @pos)
    {:ok, ea} = OdgnEcs.create(a)
    {:ok, eb} = OdgnEcs.create(b)
    assert ea == 1
    assert eb == 1

    :ok = OdgnEcs.put(a, ea, "pos", %{"x" => 10, "y" => 20})
    :ok = OdgnEcs.put(b, eb, "pos", %{"x" => 99, "y" => 88})

    :ok = OdgnEcs.define_collection(a, "kv", :string)
    :ok = OdgnEcs.define_collection(b, "kv", :string)
    :ok = OdgnEcs.host_put(a, "kv", "k", "from-a")
    :ok = OdgnEcs.host_put(b, "kv", "k", "from-b")

    assert OdgnEcs.get(a, ea, "pos") == %{"x" => 10, "y" => 20}
    assert OdgnEcs.get(b, eb, "pos") == %{"x" => 99, "y" => 88}
    assert OdgnEcs.host_get(a, "kv", "k") == {:ok, "from-a"}
    assert OdgnEcs.host_get(b, "kv", "k") == {:ok, "from-b"}

    # Cannot delete while a Writer is active
    assert {:error, %Error{kind: :mnesia}} = Mnesia.delete_world(id_a)

    :ok = OdgnEcs.close(a)
    :ok = Mnesia.delete_world(id_a)
    assert {:ok, false} = Mnesia.world_exists?(id_a)
    assert {:ok, true} = Mnesia.world_exists?(id_b)
    assert OdgnEcs.get(b, eb, "pos") == %{"x" => 99, "y" => 88}

    :ok = OdgnEcs.close(b)
    :ok = Mnesia.delete_world(id_b)
  end

  test "enforces a single Writer per World ID and releases lock on close or process crash" do
    {:ok, w1} = OdgnEcs.open(backend: Mnesia)
    wid = OdgnEcs.world_id(w1)
    assert Mnesia.writer_generation(w1) == 1

    # Same process cannot open a second Writer for the same World ID
    assert {:error, %Error{kind: :mnesia}} = OdgnEcs.open(backend: Mnesia, world_id: wid)

    # Another process cannot open a second Writer for the same World ID
    task = Task.async(fn -> OdgnEcs.open(backend: Mnesia, world_id: wid) end)
    assert {:error, %Error{kind: :mnesia}} = Task.await(task)

    :ok = OdgnEcs.close(w1)

    # Reopening succeeds and bumps writer_generation
    {:ok, w2} = OdgnEcs.open(backend: Mnesia, world_id: wid)
    assert Mnesia.writer_generation(w2) == 2
    :ok = OdgnEcs.close(w2)

    # Crashing a Writer process releases its lock automatically and discards uncommitted writes
    parent = self()

    {pid, ref} =
      spawn_monitor(fn ->
        {:ok, w} = OdgnEcs.open(backend: Mnesia, world_id: wid)
        {:ok, w} = OdgnEcs.define(w, @pos)
        {:ok, e1} = OdgnEcs.create(w)
        :ok = OdgnEcs.put(w, e1, "pos", %{"x" => 1, "y" => 2})

        # Uncommitted transaction abandoned on crash
        :ok = OdgnEcs.begin(w)
        {:ok, _e2} = OdgnEcs.create(w)
        :ok = OdgnEcs.put(w, e1, "pos", %{"x" => 999, "y" => 999})

        send(parent, :ready_to_crash)
        Process.exit(self(), :kill)
      end)

    assert_receive :ready_to_crash
    assert_receive {:DOWN, ^ref, :process, ^pid, :killed}

    {:ok, w3} = OdgnEcs.open(backend: Mnesia, world_id: wid)
    assert Mnesia.writer_generation(w3) == 4
    assert OdgnEcs.entities(w3) == [1]
    assert OdgnEcs.get(w3, 1, "pos") == %{"x" => 1, "y" => 2}
    # Temporary Change set is empty on fresh open
    assert OdgnEcs.take_changes(w3) == []

    :ok = OdgnEcs.close(w3)
    :ok = Mnesia.delete_world(wid)
  end

  # -- Disk-backed persistence across real Mnesia restart ---------------------

  test "preserves committed ECS, EDL, System, timer, Host, receipt and Waiting state across Mnesia restart" do
    edl = """
    atom room {
      pos { x: 1 y: 2 }
    }
    entity hall: room {}
    entity foyer: room {}
    """

    {:ok, w} = OdgnEcs.open(backend: Mnesia)
    wid = OdgnEcs.world_id(w)
    {:ok, w} = OdgnEcs.define(w, @pos)
    {:ok, w} = OdgnEcs.define(w, @wallet)
    {:ok, w} = OdgnEdl.build(w, edl)

    hall = OdgnEdl.entity_named(w, "hall")
    foyer = OdgnEdl.entity_named(w, "foyer")
    :ok = OdgnEcs.delete(w, foyer)

    :ok = OdgnEcs.define_collection(w, "outbox", :string)
    :ok = OdgnEcs.host_put(w, "outbox", "k1", %{"msg" => "hello"})
    :ok = OdgnEcs.host_put(w, "outbox", "k_null", nil)

    sys = %System{name: "regen", every: 100, query: [with: ["pos"]], run: fn _, _ -> :ok end}
    :ok = System.arm(w, [sys], 50)

    engine = OdgnEcsEngine.new(w)

    {{:ok, _}, _engine} =
      OdgnEcsEngine.step(
        engine,
        fn step ->
          :ok = OdgnEcs.put(step.world, hall, "wallet", %{"gold" => 42})

          :ok =
            OdgnEcsEngine.Timers.schedule(step.world, %{
              owner: hall,
              script: "host_tick",
              name: "burn",
              at: 500_000,
              message: "tick",
              args: "[1]"
            })

          {:ok, _wid} =
            step.world.backend.engine_insert_waiting(step.world.state, hall, "pending_cmd")

          :ok
        end,
        at: 250,
        idempotency_key: "step-1",
        receipt_result: %{"saved" => true}
      )

    [timer_before] = w.backend.engine_list_timers(w.state, [])

    # Start an uncommitted write and abandon it before restart
    :ok = OdgnEcs.begin(w)
    :ok = OdgnEcs.put(w, hall, "wallet", %{"gold" => 9999})
    :ok = OdgnEcs.close(w)

    # Full disk-backed Mnesia stop + start
    restart_mnesia!()

    {:ok, w2} = OdgnEcs.open(backend: Mnesia, world_id: wid)
    assert OdgnEcs.world_id(w2) == wid
    assert Mnesia.writer_generation(w2) == 2

    # Committed ECS & EDL state survived; uncommitted write did not
    assert OdgnEdl.entity_named(w2, "hall") == hall
    assert OdgnEdl.entity_named(w2, "foyer") == nil
    assert OdgnEcs.get(w2, hall, "wallet") == %{"gold" => 42}
    assert OdgnEcs.get(w2, hall, "pos") == %{"x" => 1, "y" => 2}
    assert w2.backend.edl_deleted_names(w2.state) == %{"foyer" => foyer}

    # Change set starts empty on reopen
    assert OdgnEcs.take_changes(w2) == []

    # Host collections preserve stored nil vs missing
    assert OdgnEcs.host_get(w2, "outbox", "k1") == {:ok, %{"msg" => "hello"}}
    assert OdgnEcs.host_get(w2, "outbox", "k_null") == {:ok, nil}
    assert OdgnEcs.host_get(w2, "outbox", "missing") == :not_found

    # Systems, World time, timers & monotonic timer ID floor survived
    assert OdgnEcs.system_runs(w2) == %{"regen" => 50}
    assert OdgnEcsEngine.Tables.world_time(w2) == 250
    assert w2.backend.engine_list_timers(w2.state, []) == [timer_before]

    :ok =
      OdgnEcsEngine.Timers.schedule(w2, %{
        owner: hall,
        script: "host_tick",
        name: "second",
        at: 600_000,
        message: "tick",
        args: "[]"
      })

    [_, second_timer] = w2.backend.engine_list_timers(w2.state, [])
    assert second_timer["id"] > timer_before["id"]

    # Waiting inputs reported abandoned once on restart
    assert OdgnEcsEngine.Tables.take_waiting(w2) == [%{actor: hall, input: "pending_cmd"}]
    assert OdgnEcsEngine.Tables.take_waiting(w2) == []

    # Step receipt survived restart and deduplicates retries without re-running Step
    engine2 = OdgnEcsEngine.new(w2)

    {{:ok, dup}, _engine2} =
      OdgnEcsEngine.step(
        engine2,
        fn _ -> raise "must not re-run after restart" end,
        at: 999,
        idempotency_key: "step-1"
      )

    assert dup.deduplicated == true
    assert dup.world_time == 250

    assert dup.receipt == %{
             key: "step-1",
             world_time: 250,
             has_result: true,
             result: %{"saved" => true}
           }

    assert {:ok, 1} = OdgnEcsEngine.prune_receipts(w2, keys: ["step-1"])
    assert :not_found = OdgnEcsEngine.get_receipt(w2, "step-1")

    :ok = OdgnEcs.close(w2)
    :ok = Mnesia.delete_world(wid)
  end

  test "explicit RAM-only table drops state on Mnesia restart while disc_copies survives" do
    ram_table = :odgn_ecs_mnesia_ram_restart_test
    :ok = Mnesia.ensure_tables(table: ram_table, storage: :ram_copies)

    {:ok, ram_world} = OdgnEcs.open(backend: Mnesia, table: ram_table, storage: :ram_copies)
    ram_id = OdgnEcs.world_id(ram_world)
    {:ok, ram_world} = OdgnEcs.define(ram_world, @pos)
    {:ok, eid} = OdgnEcs.create(ram_world)
    :ok = OdgnEcs.put(ram_world, eid, "pos", %{"x" => 5, "y" => 6})
    :ok = OdgnEcs.close(ram_world)

    restart_mnesia!()
    :ok = :mnesia.wait_for_tables([ram_table], 5_000)

    assert {:ok, false} = Mnesia.world_exists?(ram_id, table: ram_table)
    {:atomic, :ok} = :mnesia.delete_table(ram_table)
  end

  # -- Forced transaction retry -----------------------------------------------

  test "forced Mnesia transaction retry runs Step, output and on_step application code once" do
    {:ok, world} = OdgnEcs.open(backend: Mnesia)
    wid = OdgnEcs.world_id(world)
    {:ok, world} = OdgnEcs.define(world, @wallet)
    {:ok, hero} = OdgnEcs.create(world)
    :ok = OdgnEcs.put(world, hero, "wallet", %{"gold" => 10})

    step_runs = :counters.new(1, [])
    output_runs = :counters.new(1, [])
    on_step_runs = :counters.new(1, [])

    parent = self()
    restarts_before = :mnesia.system_info(:transaction_restarts)
    blocker_ref = :ets.new(:blocker_ref, [:set, :public])

    engine =
      OdgnEcsEngine.new(world,
        output: fn ->
          :counters.add(output_runs, 1, 1)

          # Start an older Mnesia transaction right before commit! holds a write
          # lock on {wid, :meta} until Mnesia restarts the commit transaction.
          blocker =
            Task.async(fn ->
              :mnesia.transaction(fn ->
                [{:odgn_ecs_mnesia, {^wid, :meta}, _}] =
                  :mnesia.wread({:odgn_ecs_mnesia, {wid, :meta}})

                send(parent, :lock_held)
                wait_for_restart(restarts_before, 400)
                :blocker_done
              end)
            end)

          :ets.insert(blocker_ref, {:task, blocker})
          assert_receive :lock_held
          :ok_out
        end,
        on_step: fn _ ->
          :counters.add(on_step_runs, 1, 1)
        end
      )

    {{:ok, out}, _engine} =
      OdgnEcsEngine.step(
        engine,
        fn step ->
          :counters.add(step_runs, 1, 1)
          :ok = OdgnEcs.put(step.world, hero, "wallet", %{"gold" => 25})
          :purchased
        end,
        at: 100,
        idempotency_key: "retry-tx-1",
        receipt_result: "ok"
      )

    [{:task, blocker}] = :ets.lookup(blocker_ref, :task)
    :ets.delete(blocker_ref)
    assert {:atomic, :blocker_done} = Task.await(blocker)
    restarts_after = :mnesia.system_info(:transaction_restarts)

    assert restarts_after > restarts_before
    assert :counters.get(step_runs, 1) == 1
    assert :counters.get(output_runs, 1) == 1
    assert :counters.get(on_step_runs, 1) == 1
    assert out.result == :purchased
    assert out.output == :ok_out
    assert OdgnEcs.get(world, hero, "wallet") == %{"gold" => 25}
    assert {:ok, %{result: "ok"}} = OdgnEcsEngine.get_receipt(world, "retry-tx-1")

    :ok = OdgnEcs.close(world)
    :ok = Mnesia.delete_world(wid)
  end

  # -- Failed commits & generation fencing ------------------------------------

  test "failed commit from stale Writer generation reverts working state and stops engine" do
    {:ok, world} = OdgnEcs.open(backend: Mnesia)
    wid = OdgnEcs.world_id(world)
    {:ok, world} = OdgnEcs.define(world, @wallet)
    {:ok, hero} = OdgnEcs.create(world)
    :ok = OdgnEcs.put(world, hero, "wallet", %{"gold" => 50})

    # Simulate another Writer taking authority (bumping persisted writer_generation)
    {:atomic, :ok} =
      :mnesia.transaction(fn ->
        :mnesia.write({:odgn_ecs_mnesia, {wid, :meta}, %{format: 1, writer_generation: 2}})
      end)

    # Direct OdgnEcs.commit fails with :stale_writer and reverts working state to committed snapshot
    :ok = OdgnEcs.begin(world)
    :ok = OdgnEcs.put(world, hero, "wallet", %{"gold" => 999})
    assert {:error, %Error{kind: :stale_writer}} = OdgnEcs.commit(world)
    assert world.backend.in_transaction?(world.state) == false
    assert OdgnEcs.get(world, hero, "wallet") == %{"gold" => 50}

    # Engine stops on failed commit (ADR 0006)
    engine = OdgnEcsEngine.new(world)

    assert {:commit_failed, %Error{kind: :stale_writer}} =
             catch_exit(
               OdgnEcsEngine.step(
                 engine,
                 fn step -> :ok = OdgnEcs.put(step.world, hero, "wallet", %{"gold" => 123}) end,
                 at: 100
               )
             )

    assert OdgnEcsEngine.stopped?(engine) == true
    assert OdgnEcs.get(world, hero, "wallet") == %{"gold" => 50}

    :ok = OdgnEcs.close(world)
    :ok = Mnesia.delete_world(wid)
  end

  # -- Nested savepoints & rollback -------------------------------------------

  test "reopening seeds Entity IDs from the live Mnesia records before any deletion" do
    {:ok, world} = OdgnEcs.open(backend: Mnesia)
    wid = OdgnEcs.world_id(world)
    {:ok, kept} = OdgnEcs.create(world)
    {:ok, deleted} = OdgnEcs.create(world)
    :ok = OdgnEcs.delete(world, deleted)
    :ok = OdgnEcs.close(world)

    {:ok, reopened} = OdgnEcs.open(backend: Mnesia, world_id: wid)
    :ok = OdgnEcs.delete(reopened, kept)
    assert {:ok, ^deleted} = OdgnEcs.create(reopened)
    :ok = OdgnEcs.close(reopened)
  end

  test "nested savepoints and outermost savepoints commit and roll back cleanly in Mnesia" do
    {:ok, world} = OdgnEcs.open(backend: Mnesia)
    wid = OdgnEcs.world_id(world)
    {:ok, world} = OdgnEcs.define(world, @wallet)
    {:ok, e1} = OdgnEcs.create(world)

    # Nested rollback inside begin
    :ok = OdgnEcs.begin(world)
    :ok = OdgnEcs.put(world, e1, "wallet", %{"gold" => 10})
    :ok = OdgnEcs.savepoint(world, "s1")
    {:ok, e2} = OdgnEcs.create(world)
    :ok = OdgnEcs.put(world, e2, "wallet", %{"gold" => 20})
    :ok = OdgnEcs.savepoint(world, "s2")
    {:ok, _e3} = OdgnEcs.create(world)
    :ok = OdgnEcs.put(world, e1, "wallet", %{"gold" => 99})
    :ok = OdgnEcs.rollback_to(world, "s2")
    :ok = OdgnEcs.release(world, "s1")
    :ok = OdgnEcs.commit(world)

    # Released savepoint undone by outer rollback
    :ok = OdgnEcs.begin(world)
    :ok = OdgnEcs.savepoint(world, "inner")
    :ok = OdgnEcs.put(world, e1, "wallet", %{"gold" => 500})
    :ok = OdgnEcs.release(world, "inner")
    :ok = OdgnEcs.rollback(world)

    # Outermost savepoint (outside begin) commits on release and discards on rollback_to
    :ok = OdgnEcs.savepoint(world, "outer_commit")
    :ok = OdgnEcs.put(world, e2, "wallet", %{"gold" => 30})
    :ok = OdgnEcs.release(world, "outer_commit")

    :ok = OdgnEcs.savepoint(world, "outer_abort")
    :ok = OdgnEcs.put(world, e2, "wallet", %{"gold" => 777})
    :ok = OdgnEcs.rollback_to(world, "outer_abort")

    :ok = OdgnEcs.close(world)

    {:ok, reopened} = OdgnEcs.open(backend: Mnesia, world_id: wid)
    assert OdgnEcs.entities(reopened) == [e1, e2]
    assert OdgnEcs.get(reopened, e1, "wallet") == %{"gold" => 10}
    assert OdgnEcs.get(reopened, e2, "wallet") == %{"gold" => 30}

    :ok = OdgnEcs.close(reopened)
    :ok = Mnesia.delete_world(wid)
  end

  # -- Restore & Fork Writer authority and collision guards -------------------

  test "Restore enforces fresh writer_generation, hands off Writer lock and refuses same-table collisions" do
    {:ok, source} = OdgnEcs.open(backend: Mnesia)
    source_id = OdgnEcs.world_id(source)
    {:ok, source} = OdgnEcs.define(source, @wallet)
    {:ok, hero} = OdgnEcs.create(source)
    :ok = OdgnEcs.put(source, hero, "wallet", %{"gold" => 77})
    {:ok, snap} = OdgnEcs.snapshot(source)

    # Active Writer in same table blocks Restore
    {:ok, dest_same} = OdgnEcs.open(backend: Mnesia)
    temp_id = OdgnEcs.world_id(dest_same)

    assert {:error, %Error{kind: :mnesia}} =
             OdgnEcs.restore(snap, dest_same, writer_generation: 2)

    assert OdgnEcs.world_id(dest_same) == temp_id
    :ok = OdgnEcs.close(source)

    # Even after closing source, existing committed state under source_id blocks lossy clobber
    assert {:error, %Error{kind: :lossy_transfer}} =
             OdgnEcs.restore(snap, dest_same, writer_generation: 2)

    assert OdgnEcs.world_id(dest_same) == temp_id

    # Deleting source_id allows restoring into dest_same, cleans up temp_id, and persists generation
    :ok = Mnesia.delete_world(source_id)

    {:ok, restored, %{writer_generation: 5}} =
      OdgnEcs.restore(snap, dest_same, writer_generation: 5)

    assert OdgnEcs.world_id(restored) == source_id
    assert Mnesia.writer_generation(restored) == 5
    assert {:ok, false} = Mnesia.world_exists?(temp_id)
    assert OdgnEcs.get(restored, hero, "wallet") == %{"gold" => 77}

    # Closing and attempting Restore into an empty World with a stale generation fails with :authority_required
    :ok = OdgnEcs.close(restored)

    {:ok, empty_same_id} =
      OdgnEcs.open(backend: Mnesia, table: :odgn_ecs_mnesia_transfer_dest, world_id: source_id)

    :ok = OdgnEcs.close(empty_same_id)

    {:ok, empty_reopened} =
      OdgnEcs.open(backend: Mnesia, table: :odgn_ecs_mnesia_transfer_dest, world_id: source_id)

    assert Mnesia.writer_generation(empty_reopened) == 2

    assert {:error, %Error{kind: :authority_required}} =
             OdgnEcs.restore(snap, empty_reopened, writer_generation: 2)

    assert {:ok, restored_higher, %{writer_generation: 3}} =
             OdgnEcs.restore(snap, empty_reopened, writer_generation: 3)

    assert Mnesia.writer_generation(restored_higher) == 3

    :ok = OdgnEcs.close(restored_higher)
    :ok = Mnesia.delete_world(source_id)
    :ok = Mnesia.delete_world(source_id, table: :odgn_ecs_mnesia_transfer_dest)
  end

  test "rejects calls inside an enclosing :mnesia.transaction/1 without leaving ETS ahead of Mnesia" do
    {:ok, world} = OdgnEcs.open(backend: Mnesia)
    wid = OdgnEcs.world_id(world)

    {:atomic, :ok} =
      :mnesia.transaction(fn ->
        assert {:error, %Error{kind: :mnesia}} = OdgnEcs.open(backend: Mnesia)
        assert {:error, %Error{kind: :mnesia}} = Mnesia.ensure_tables()
        assert {:error, %Error{kind: :mnesia}} = Mnesia.delete_world(wid)

        assert_raise Error, ~r/enclosing :mnesia\.transaction/, fn ->
          OdgnEcs.create(world)
        end

        :ok
      end)

    assert OdgnEcs.exists?(world, 1) == false
    assert OdgnEcs.entities(world) == []

    # Also refuses explicit commit inside an enclosing Mnesia transaction
    :ok = OdgnEcs.begin(world)
    {:ok, eid} = OdgnEcs.create(world)

    {:atomic, :ok} =
      :mnesia.transaction(fn ->
        assert {:error, %Error{kind: :mnesia}} = OdgnEcs.commit(world)
        :ok
      end)

    assert OdgnEcs.exists?(world, eid) == false
    assert world.backend.in_transaction?(world.state) == false

    :ok = OdgnEcs.close(world)
    :ok = Mnesia.delete_world(wid)
  end

  test "Restore refuses targets with newer or invalid metadata format and leaves target unchanged" do
    {:ok, source} = OdgnEcs.open(backend: Mnesia)
    target_id = OdgnEcs.world_id(source)
    {:ok, source} = OdgnEcs.define(source, @wallet)
    {:ok, hero} = OdgnEcs.create(source)
    :ok = OdgnEcs.put(source, hero, "wallet", %{"gold" => 12})
    {:ok, snap} = OdgnEcs.snapshot(source)
    :ok = OdgnEcs.close(source)
    :ok = Mnesia.delete_world(target_id)

    dest_table = :odgn_ecs_mnesia_transfer_dest

    for {meta, expected_kind} <- [
          {%{format: 99, writer_generation: 1}, :newer_format},
          {%{format: 0, writer_generation: 1}, :invalid_format}
        ] do
      {:atomic, :ok} =
        :mnesia.transaction(fn ->
          :mnesia.write({dest_table, {target_id, :meta}, meta})
        end)

      {:ok, dest} = OdgnEcs.open(backend: Mnesia, table: dest_table)
      temp_id = OdgnEcs.world_id(dest)

      assert {:error, %Error{kind: ^expected_kind}} =
               OdgnEcs.restore(snap, dest, writer_generation: 3)

      assert OdgnEcs.world_id(dest) == temp_id

      {:atomic, [{^dest_table, {^target_id, :meta}, ^meta}]} =
        :mnesia.transaction(fn -> :mnesia.read({dest_table, {target_id, :meta}}) end)

      :ok = OdgnEcs.close(dest)
      :ok = Mnesia.delete_world(temp_id, table: dest_table)
      :ok = Mnesia.delete_world(target_id, table: dest_table)
    end
  end

  test "failed commit and outer release refresh public definition cache and do not resurrect consumed Change sets" do
    other = %Component{name: "other", columns: [%Column{name: "n", type: :int}]}
    {:ok, world} = OdgnEcs.open(backend: Mnesia)
    wid = OdgnEcs.world_id(world)
    {:ok, world} = OdgnEcs.define(world, @wallet)
    {:ok, hero} = OdgnEcs.create(world)
    :ok = OdgnEcs.put(world, hero, "wallet", %{"gold" => 10})

    # Consume Change set before entering transaction
    assert [{^hero, "wallet", :added, %{"gold" => 10}}] = OdgnEcs.take_changes(world)
    assert OdgnEcs.take_changes(world) == []

    # Force stale generation so commit fails
    {:atomic, :ok} =
      :mnesia.transaction(fn ->
        :mnesia.write({:odgn_ecs_mnesia, {wid, :meta}, %{format: 1, writer_generation: 2}})
      end)

    :ok = OdgnEcs.begin(world)
    {:ok, world} = OdgnEcs.define(world, other)
    :ok = OdgnEcs.put(world, hero, "other", %{"n" => 1})
    assert {:error, %Error{kind: :stale_writer}} = OdgnEcs.commit(world)

    # Public definition cache matches backend and consumed Change set stays empty
    assert OdgnEcs.component(world, "other") == nil
    assert world.backend.definition(world.state, "other") == nil
    assert OdgnEcs.take_changes(world) == []

    # Same guarantee for failed outermost savepoint release
    :ok = OdgnEcs.savepoint(world, "outer")
    {:ok, world} = OdgnEcs.define(world, other)
    :ok = OdgnEcs.put(world, hero, "other", %{"n" => 2})
    assert {:error, %Error{kind: :stale_writer}} = OdgnEcs.release(world, "outer")

    assert OdgnEcs.component(world, "other") == nil
    assert world.backend.definition(world.state, "other") == nil
    assert OdgnEcs.take_changes(world) == []

    :ok = OdgnEcs.close(world)
    :ok = Mnesia.delete_world(wid)
  end

  test "closing and restoring from another process releases and hands off the Writer lock cleanly" do
    {:ok, w1} = OdgnEcs.open(backend: Mnesia)
    wid = OdgnEcs.world_id(w1)

    # Close from a Task process (not the opener)
    assert :ok = Task.await(Task.async(fn -> OdgnEcs.close(w1) end))

    # Reopen and delete succeed immediately without waiting for the opener to exit
    {:ok, w2} = OdgnEcs.open(backend: Mnesia, world_id: wid)
    {:ok, w2} = OdgnEcs.define(w2, @wallet)
    {:ok, hero} = OdgnEcs.create(w2)
    :ok = OdgnEcs.put(w2, hero, "wallet", %{"gold" => 33})
    {:ok, snap} = OdgnEcs.snapshot(w2)
    :ok = OdgnEcs.close(w2)
    :ok = Mnesia.delete_world(wid)

    # Open Empty destination in caller, run Restore (lock handoff) from a Task
    {:ok, dest} = OdgnEcs.open(backend: Mnesia)
    temp_id = OdgnEcs.world_id(dest)

    {:ok, restored, %{writer_generation: 3}} =
      Task.await(Task.async(fn -> OdgnEcs.restore(snap, dest, writer_generation: 3) end))

    assert OdgnEcs.world_id(restored) == wid
    assert {:ok, false} = Mnesia.world_exists?(temp_id)
    # Old temporary lock is released; new lock is held and released on close from yet another Task
    assert {:error, %Error{kind: :mnesia}} = OdgnEcs.open(backend: Mnesia, world_id: wid)
    assert :ok = Task.await(Task.async(fn -> OdgnEcs.close(restored) end))
    assert :ok = Mnesia.delete_world(wid)
  end

  test "post-commit sync_log failure keeps ETS aligned with Mnesia, invalidates handle, and stops engine" do
    # 1. Explicit begin/commit
    fail_sync = :atomics.new(1, [])

    sync_log = fn ->
      if :atomics.get(fail_sync, 1) == 1, do: {:error, :enospc}, else: :mnesia.sync_log()
    end

    {:ok, w1} = OdgnEcs.open(backend: Mnesia, sync_log: sync_log)
    wid1 = OdgnEcs.world_id(w1)
    {:ok, w1} = OdgnEcs.define(w1, @wallet)
    {:ok, e1} = OdgnEcs.create(w1)
    :ok = OdgnEcs.put(w1, e1, "wallet", %{"gold" => 10})

    {:ok, history} = OdgnEcs.Inspect.start_recording(w1, systems: true)

    system = %OdgnEcs.System{
      name: "credit",
      every: 1,
      run: fn _, _ -> OdgnEcs.put(w1, e1, "wallet", %{"gold" => 99}) end
    }

    :atomics.put(fail_sync, 1, 1)
    :ok = OdgnEcs.begin(w1)
    :ok = OdgnEcs.System.run(w1, system, 1, nil)
    assert {:error, %Error{kind: :mnesia, message: msg}} = OdgnEcs.commit(w1)
    assert msg =~ "sync_log"
    assert w1.backend.in_transaction?(w1.state) == false

    assert [
             %{type: :system, sequence: 1},
             %{type: :outcome, execution: 1, outcome: :returned},
             %{type: :transaction, execution: 1, outcome: :unknown, commit: nil}
           ] = OdgnEcs.Recording.read(history).records

    # ETS working copy matches Mnesia's already-committed state (not reverted to 10)
    assert OdgnEcs.get(w1, e1, "wallet") == %{"gold" => 99}
    # Invalidated handle refuses further writes and transactions until closed and reopened
    assert {:error, %Error{kind: :mnesia}} = OdgnEcs.begin(w1)
    assert {:error, %Error{kind: :mnesia}} = OdgnEcs.put(w1, e1, "wallet", %{"gold" => 100})
    assert_raise Error, ~r/sync_log/, fn -> OdgnEcs.create(w1) end
    :ok = OdgnEcs.close(w1)

    {:ok, w1_reopened} = OdgnEcs.open(backend: Mnesia, world_id: wid1)
    assert OdgnEcs.get(w1_reopened, e1, "wallet") == %{"gold" => 99}
    :ok = OdgnEcs.close(w1_reopened)
    :ok = Mnesia.delete_world(wid1)

    # 2. Auto-commit write and outermost savepoint release
    :atomics.put(fail_sync, 1, 0)
    {:ok, w2} = OdgnEcs.open(backend: Mnesia, sync_log: sync_log)
    wid2 = OdgnEcs.world_id(w2)
    {:ok, w2} = OdgnEcs.define(w2, @wallet)
    {:ok, e2} = OdgnEcs.create(w2)

    :atomics.put(fail_sync, 1, 1)
    assert {:error, %Error{kind: :mnesia}} = OdgnEcs.put(w2, e2, "wallet", %{"gold" => 42})
    assert OdgnEcs.get(w2, e2, "wallet") == %{"gold" => 42}
    assert {:error, %Error{kind: :mnesia}} = OdgnEcs.put(w2, e2, "wallet", %{"gold" => 43})
    :ok = OdgnEcs.close(w2)

    # sync_log failure during open releases the Writer lock so a subsequent open succeeds
    assert {:error, %Error{kind: :mnesia}} =
             OdgnEcs.open(backend: Mnesia, world_id: wid2, sync_log: sync_log)

    :atomics.put(fail_sync, 1, 0)
    {:ok, w2_reopened} = OdgnEcs.open(backend: Mnesia, world_id: wid2, sync_log: sync_log)
    assert OdgnEcs.get(w2_reopened, e2, "wallet") == %{"gold" => 42}
    :ok = OdgnEcs.savepoint(w2_reopened, "outer")
    :ok = OdgnEcs.put(w2_reopened, e2, "wallet", %{"gold" => 77})
    :atomics.put(fail_sync, 1, 1)
    assert {:error, %Error{kind: :mnesia}} = OdgnEcs.release(w2_reopened, "outer")
    assert w2_reopened.backend.in_transaction?(w2_reopened.state) == false
    assert OdgnEcs.get(w2_reopened, e2, "wallet") == %{"gold" => 77}
    assert {:error, %Error{kind: :mnesia}} = OdgnEcs.savepoint(w2_reopened, "again")
    :ok = OdgnEcs.close(w2_reopened)
    :ok = Mnesia.delete_world(wid2)

    # 3. OdgnEcsEngine stops on sync_log failure and reopening deduplicates committed receipt
    :atomics.put(fail_sync, 1, 0)
    {:ok, w3} = OdgnEcs.open(backend: Mnesia, sync_log: sync_log)
    wid3 = OdgnEcs.world_id(w3)
    {:ok, w3} = OdgnEcs.define(w3, @wallet)
    {:ok, e3} = OdgnEcs.create(w3)
    engine = OdgnEcsEngine.new(w3)

    :atomics.put(fail_sync, 1, 1)

    assert {:commit_failed, %Error{kind: :mnesia}} =
             catch_exit(
               OdgnEcsEngine.step(
                 engine,
                 fn step -> :ok = OdgnEcs.put(step.world, e3, "wallet", %{"gold" => 88}) end,
                 at: 100,
                 idempotency_key: "sync-fail-1",
                 receipt_result: "committed"
               )
             )

    assert OdgnEcsEngine.stopped?(engine) == true
    assert OdgnEcs.get(w3, e3, "wallet") == %{"gold" => 88}
    :ok = OdgnEcs.close(w3)

    {:ok, w3_reopened} = OdgnEcs.open(backend: Mnesia, world_id: wid3)
    assert OdgnEcs.get(w3_reopened, e3, "wallet") == %{"gold" => 88}

    {{:ok, %{deduplicated: true, receipt: %{result: "committed"}}}, _} =
      OdgnEcsEngine.step(
        OdgnEcsEngine.new(w3_reopened),
        fn _step -> flunk("retried Step must deduplicate instead of running again") end,
        at: 200,
        idempotency_key: "sync-fail-1",
        receipt_result: "other"
      )

    :ok = OdgnEcs.close(w3_reopened)
    :ok = Mnesia.delete_world(wid3)
  end

  test "quorum_status, check_authority, retire_world, min_generation, and replication option validation" do
    # Option validation
    assert {:error, %Error{kind: :invalid_value}} = Mnesia.ensure_tables(replicas: [])
    assert {:error, %Error{kind: :invalid_value}} = Mnesia.ensure_tables(replicas: ["not_atom"])

    assert {:error, %Error{kind: :invalid_value}} =
             Mnesia.ensure_tables(replicas: [node(), :"other@127.0.0.1"], majority: false)

    assert {:error, %Error{kind: :mnesia}} =
             Mnesia.ensure_tables(table: :missing_local_rep_tbl, replicas: [:"other@127.0.0.1"])

    assert {:error, %Error{kind: :invalid_value}} = Mnesia.prepare_resync(:odgn_ecs_mnesia, [])

    assert {:error, %Error{kind: :invalid_value}} =
             Mnesia.prepare_resync(:odgn_ecs_mnesia, [node()])

    assert {:error, %Error{kind: :authority_required}} =
             OdgnEcs.open(backend: Mnesia, min_generation: 0)

    # Single-node quorum_status and check_authority
    {:ok, world} = OdgnEcs.open(backend: Mnesia)
    wid = OdgnEcs.world_id(world)
    {:ok, world} = OdgnEcs.define(world, @wallet)
    {:ok, hero} = OdgnEcs.create(world)
    :ok = OdgnEcs.put(world, hero, "wallet", %{"gold" => 40})
    {:ok, snap1} = OdgnEcs.snapshot(world)

    assert {:ok,
            %{
              table: :odgn_ecs_mnesia,
              local_copy?: true,
              quorum_size: 1,
              has_majority?: true
            }} = Mnesia.quorum_status(world)

    assert :ok = Mnesia.check_authority(world)
    assert :ok = Mnesia.check_authority(world, verify_generation: true)

    # Cannot prepare_resync while a local Writer is open on the table
    assert {:error, %Error{kind: :mnesia}} =
             Mnesia.prepare_resync(:odgn_ecs_mnesia, [:"other@127.0.0.1"])

    # Cannot retire while local Writer is open
    assert {:error, %Error{kind: :mnesia}} = Mnesia.retire_world(wid)

    # Busy wins even if the Writer loses authority during a transaction.
    :ok = OdgnEcs.begin(world)
    # Stale generation detected by default check_authority/1 (verify_generation: true)
    {:atomic, :ok} =
      :mnesia.transaction(fn ->
        :mnesia.write({:odgn_ecs_mnesia, {wid, :meta}, %{format: 1, writer_generation: 2}})
      end)

    assert {:error, %Error{kind: :stale_writer}} = Mnesia.check_authority(world)
    assert {:error, :busy} = OdgnEcs.Inspect.entity(world, hero)
    :ok = OdgnEcs.rollback(world)
    assert {:error, %Error{kind: :stale_writer}} = OdgnEcs.Inspect.entity(world, hero)

    assert {:error, %Error{kind: :stale_writer}} =
             OdgnEcs.Inspect.references(world, hero, :incoming, limit: -1)

    assert :ok = Mnesia.check_authority(world, verify_generation: false)

    :ok = OdgnEcs.close(world)
    assert {:error, %Error{kind: :mnesia}} = Mnesia.check_authority(world)

    # min_generation rejects stale floor and accepts strictly higher floor
    assert {:error, %Error{kind: :authority_required}} =
             OdgnEcs.open(backend: Mnesia, world_id: wid, min_generation: 2)

    {:ok, w3} = OdgnEcs.open(backend: Mnesia, world_id: wid, min_generation: 4)
    assert Mnesia.writer_generation(w3) == 4
    :ok = OdgnEcs.put(w3, hero, "wallet", %{"gold" => 999})
    :ok = OdgnEcs.close(w3)

    # retire_world refuses nonexistent World IDs without inventing metadata
    missing_id = OdgnEcs.Format.generate_world_id()
    assert {:error, %Error{kind: :mnesia}} = Mnesia.retire_world(missing_id)
    assert {:ok, false} = Mnesia.world_exists?(missing_id)

    # retire_world clears state rows, marks the World retired against open/1, and advances
    # strictly past max(persisted_gen, min_generation)
    assert {:ok, 5} = Mnesia.retire_world(wid)
    assert {:ok, true} = Mnesia.world_exists?(wid)

    assert {:error, %Error{kind: :authority_required}} =
             OdgnEcs.open(backend: Mnesia, world_id: wid)

    # When an external ledger is ahead of persisted generation (5 vs 10), retire advances past 10 -> 11
    assert {:ok, 11} = Mnesia.retire_world(wid, min_generation: 10)

    # Restoring older snap1 with <= 11 fails with :authority_required; 12 succeeds and clears retired flag
    {:ok, dest} = OdgnEcs.open(backend: Mnesia)

    assert {:error, %Error{kind: :authority_required}} =
             OdgnEcs.restore(snap1, dest, writer_generation: 10)

    assert {:error, %Error{kind: :authority_required}} =
             OdgnEcs.restore(snap1, dest, writer_generation: 11)

    assert {:ok, restored, %{writer_generation: 12}} =
             OdgnEcs.restore(snap1, dest, writer_generation: 12)

    assert Mnesia.writer_generation(restored) == 12
    assert OdgnEcs.get(restored, hero, "wallet") == %{"gold" => 40}

    :ok = OdgnEcs.close(restored)
    :ok = Mnesia.delete_world(wid)

    # Opening a new destination with an explicit min_generation floor refuses a lower Restore generation
    {:ok, floored_dest} =
      OdgnEcs.open(backend: Mnesia, world_id: snap1.world_id, min_generation: 20)

    assert Mnesia.writer_generation(floored_dest) == 20

    assert {:error, %Error{kind: :authority_required}} =
             OdgnEcs.restore(snap1, floored_dest, writer_generation: 2)

    assert {:error, %Error{kind: :authority_required}} =
             OdgnEcs.restore(snap1, floored_dest, writer_generation: 20)

    assert {:ok, floored_restored, %{writer_generation: 21}} =
             OdgnEcs.restore(snap1, floored_dest, writer_generation: 21)

    assert Mnesia.writer_generation(floored_restored) == 21
    :ok = OdgnEcs.close(floored_restored)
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
end
