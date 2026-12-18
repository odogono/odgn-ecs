defmodule OdgnEcsEngineTest do
  use ExUnit.Case, async: true

  alias OdgnEcs.{Column, Component, SQL}
  alias OdgnEcsEngine.{Delivery, Tables}

  @edl """
  atom loud {}
  entity hall { meta { props: { id: "hall" } } }
  entity bell: loud { meta { props: { id: "bell" } } }
  """

  # A ring that shows; a crack marks the bell and shows, then runs out of
  # fuel, failing its Segment; slow answers once its wait is over
  @loud """
  on ring
    show the target, "Ding!"
  end ring

  on crack
    change the target, "mark", {n: 1}
    show the target, "Crack!"
    repeat forever
    end repeat
  end crack

  on slow
    wait 2 s
    show the target, "Slow."
    return "done"
  end slow

  on judge, deciding
    veto "no"
  end judge
  """

  @defs [
    %Component{name: "meta", columns: [%Column{name: "props", type: :json}]},
    %Component{name: "mark", columns: [%Column{name: "n", type: :int}]}
  ]

  # A World whose Scripts' `show` lines go to a `shown` table, inside its
  # transaction, as a Host's outbox would, and an engine whose output is
  # those lines and whose hook tells the test process.
  defp engine(opts \\ []) do
    {:ok, world} = OdgnEcs.open(":memory:")

    world =
      Enum.reduce(OdgnEcsTalk.components() ++ @defs, world, fn c, w ->
        elem(OdgnEcs.define(w, c), 1)
      end)

    {:ok, world, _} = OdgnEdl.load(world, @edl)

    SQL.exec!(
      OdgnEcs.SQLite.conn!(world),
      "CREATE TABLE shown (id INTEGER PRIMARY KEY, text TEXT)"
    )

    {:ok, talk} =
      OdgnEcsTalk.start(world,
        on_show: fn _, text ->
          SQL.run!(OdgnEcs.SQLite.conn!(world), "INSERT INTO shown (text) VALUES (?1)", [text])
        end,
        limits: [fuel_per_run: 5_000],
        capabilities: [&OdgnEcsTalk.Timers.capability/1]
      )

    :ok = OdgnEcsTalk.load_atom_script(talk, "loud", @loud)
    test = self()

    output = fn ->
      lines =
        for [t] <- SQL.all!(OdgnEcs.SQLite.conn!(world), "SELECT text FROM shown ORDER BY id"),
            do: t

      SQL.run!(OdgnEcs.SQLite.conn!(world), "DELETE FROM shown")
      lines
    end

    OdgnEcsEngine.new(
      world,
      talk,
      Keyword.merge([output: output, on_step: &send(test, {:step, &1})], opts)
    )
  end

  defp bell(engine), do: OdgnEdl.entity_named(engine.world, "bell")
  defp to_bell(engine, message), do: %Delivery{to: bell(engine), message: message}

  describe "step/3" do
    test "sends a list of Deliveries in order, and hooks the output after the commit" do
      engine = engine()
      ring = to_bell(engine, "ring")

      {{:ok, out}, _} = OdgnEcsEngine.step(engine, [ring, ring], at: 500)

      assert out.output == ["Ding!", "Ding!"]
      assert out.world_time == 500
      assert_received {:step, {:ok, ^out}}
      assert Tables.world_time(engine.world) == 500
    end

    test "gives a callback a handle, and returns what it returns" do
      engine = engine()

      {{:ok, out}, _} =
        OdgnEcsEngine.step(engine, fn step ->
          # a Host may read the World between Deliveries, as at a Veto
          {:ok, pending} =
            OdgnEcsEngine.deliver(step, %{to_bell(engine, "judge") | asks: :decide})

          OdgnEcsEngine.pump(step)

          case OdgnEcsTalk.outcome(pending) do
            {:vetoed, reason} ->
              reason

            _ ->
              {:ok, _} = OdgnEcsEngine.deliver(step, to_bell(engine, "ring"))
              :rang
          end
        end)

      assert out.result == "no"
      assert out.output == []
    end

    test "a Script whose Segment fails loses only that Segment" do
      engine = engine()

      {{:ok, out}, engine} = OdgnEcsEngine.step(engine, [to_bell(engine, "crack")])

      assert out.output == []
      assert OdgnEcs.get(engine.world, bell(engine), "mark") == nil
    end

    test "an input that raises rolls the whole Step back, and waiting inputs carry on" do
      engine = engine()
      bell = bell(engine)
      k = fn _step, outcome -> send(self(), {:answered, outcome}) end

      {{:ok, _}, engine} =
        OdgnEcsEngine.step(engine, fn step ->
          :waiting =
            OdgnEcsEngine.ask(
              step,
              %{to_bell(engine, "slow") | asks: :request},
              %{input: "slow"},
              k
            )
        end)

      {{:error, %RuntimeError{message: "boom"}}, engine} =
        OdgnEcsEngine.step(engine, fn step ->
          :ok = OdgnEcs.put(step.world, bell, "mark", %{"n" => 2})
          {:ok, _} = OdgnEcsEngine.deliver(step, to_bell(engine, "ring"))
          raise "boom"
        end)

      assert_received {:step, {:error, %RuntimeError{}}}
      assert OdgnEcs.get(engine.world, bell, "mark") == nil
      assert [%{input: "slow"}] = waiting_rows(engine)

      engine = OdgnEcsEngine.advance(engine, 2_000)
      assert_received {:answered, {:replied, "done"}}
      assert waiting_rows(engine) == []
    end

    test "a listed Delivery that can't be sent fails the Step" do
      engine = engine()

      {{:error, %ArgumentError{}}, engine} =
        OdgnEcsEngine.step(engine, [
          to_bell(engine, "ring"),
          %Delivery{to: {:service, "nobody"}, message: "ring", asks: :request}
        ])

      assert_received {:step, {:error, _}}
      refute_received {:step, {:ok, _}}
      assert SQL.all!(OdgnEcs.SQLite.conn!(engine.world), "SELECT text FROM shown") == []

      {{:ok, out}, _engine} = OdgnEcsEngine.step(engine, [])
      assert out.output == []
      assert SQL.all!(OdgnEcs.SQLite.conn!(engine.world), "SELECT text FROM shown") == []
    end

    test "a function input that delivers and raises before any Pump does not run later" do
      engine = engine()

      {{:error, %RuntimeError{message: "boom before pump"}}, engine} =
        OdgnEcsEngine.step(engine, fn step ->
          {:ok, _} = OdgnEcsEngine.deliver(step, to_bell(engine, "ring"))
          raise "boom before pump"
        end)

      assert_received {:step, {:error, _}}
      assert SQL.all!(OdgnEcs.SQLite.conn!(engine.world), "SELECT text FROM shown") == []

      {{:ok, out}, _engine} = OdgnEcsEngine.step(engine, [])
      assert out.output == []
      assert SQL.all!(OdgnEcs.SQLite.conn!(engine.world), "SELECT text FROM shown") == []
    end
  end

  describe "Waiting inputs" do
    test "an answer after the Pumps are idle continues in the Step that sees it" do
      engine = engine()
      test = self()

      {{:ok, out}, engine} =
        OdgnEcsEngine.step(engine, fn step ->
          OdgnEcsEngine.ask(
            step,
            %{to_bell(engine, "slow") | asks: :request},
            %{actor: 7, input: "ring slowly"},
            fn step, outcome -> send(test, {:answered, step.now, outcome}) end
          )
        end)

      assert out.result == :waiting
      assert waiting_rows(engine) == [%{actor: 7, input: "ring slowly"}]
      assert OdgnEcsEngine.next_deadline(engine) == 2_000

      engine = OdgnEcsEngine.advance(engine, 1_000)
      refute_received {:answered, _, _}

      engine = OdgnEcsEngine.advance(engine, 2_000)
      assert_received {:answered, 2_000, {:replied, "done"}}
      assert_received {:step, {:ok, %{output: ["Slow."]}}}
      assert waiting_rows(engine) == []
      assert OdgnEcsEngine.next_deadline(engine) == nil
    end

    test "restart between deletion commit and the follow-up takes the abandoned input" do
      engine = engine()

      {{:ok, _}, engine} =
        OdgnEcsEngine.step(engine, fn step ->
          OdgnEcsEngine.ask(
            step,
            %{to_bell(engine, "slow") | asks: :request},
            %{input: "x"},
            fn _, _ -> :ok end
          )
        end)

      id = bell(engine)

      {{:ok, _}, engine} =
        OdgnEcsEngine.step(engine, fn step -> OdgnEcs.delete(step.world, id) end)

      assert OdgnEcsEngine.next_deadline(engine) == engine.world_time
      assert Tables.take_waiting(engine.world) == [%{actor: nil, input: "x"}]
      assert Tables.take_waiting(engine.world) == []
    end
  end

  defmodule RetryBackend do
    @behaviour OdgnEcs.Store
    alias OdgnEcs.SQLite

    @impl true
    def open(target, opts) do
      {on_commit, sqlite_opts} = Keyword.pop(opts, :on_commit)

      with {:ok, s} <- SQLite.open(target, sqlite_opts),
           do: {:ok, %{sqlite: s, on_commit: on_commit}}
    end

    @impl true
    def close(%{sqlite: s}), do: SQLite.close(s)
    @impl true
    def world_id(%{sqlite: s}), do: SQLite.world_id(s)
    @impl true
    def set_world_id(%{sqlite: s}, id), do: SQLite.set_world_id(s, id)
    @impl true
    def in_transaction?(%{sqlite: s}), do: SQLite.in_transaction?(s)
    @impl true
    def present_state(%{sqlite: s}), do: SQLite.present_state(s)
    @impl true
    def definitions(%{sqlite: s}), do: SQLite.definitions(s)
    @impl true
    def definition(%{sqlite: s}, name), do: SQLite.definition(s, name)
    @impl true
    def define(%{sqlite: s}, p, n, c), do: SQLite.define(s, p, n, c)
    @impl true
    def largest_entity_id(%{sqlite: s}), do: SQLite.largest_entity_id(s)
    @impl true
    def insert_entity(%{sqlite: s}, eid), do: SQLite.insert_entity(s, eid)
    @impl true
    def exists?(%{sqlite: s}, eid), do: SQLite.exists?(s, eid)
    @impl true
    def delete(%{sqlite: s}, eid), do: SQLite.delete(s, eid)
    @impl true
    def entities(%{sqlite: s}), do: SQLite.entities(s)
    @impl true
    def write(%{sqlite: s}, c, rows), do: SQLite.write(s, c, rows)
    @impl true
    def remove(%{sqlite: s}, c, eid), do: SQLite.remove(s, c, eid)
    @impl true
    def select(%{sqlite: s}, q, sel), do: SQLite.select(s, q, sel)
    @impl true
    def peek_changes(%{sqlite: s}), do: SQLite.peek_changes(s)
    @impl true
    def take_changes(%{sqlite: s}), do: SQLite.take_changes(s)
    @impl true
    def system_runs(%{sqlite: s}), do: SQLite.system_runs(s)
    @impl true
    def record_system_run(%{sqlite: s}, n, at), do: SQLite.record_system_run(s, n, at)
    @impl true
    def begin(%{sqlite: s}), do: SQLite.begin(s)
    @impl true
    def commit(%{sqlite: s, on_commit: nil}), do: SQLite.commit(s)
    def commit(%{sqlite: s, on_commit: f}), do: f.(fn -> SQLite.commit(s) end)
    @impl true
    def rollback(%{sqlite: s}), do: SQLite.rollback(s)
    @impl true
    def savepoint(%{sqlite: s}, n), do: SQLite.savepoint(s, n)
    @impl true
    def release(%{sqlite: s}, n), do: SQLite.release(s, n)
    @impl true
    def rollback_to(%{sqlite: s}, n), do: SQLite.rollback_to(s, n)
    @impl true
    def edl_ensure(%{sqlite: s}), do: SQLite.edl_ensure(s)
    @impl true
    def edl_hash(%{sqlite: s}), do: SQLite.edl_hash(s)
    @impl true
    def edl_put_hash(%{sqlite: s}, h), do: SQLite.edl_put_hash(s, h)
    @impl true
    def edl_atom_names(%{sqlite: s}), do: SQLite.edl_atom_names(s)
    @impl true
    def edl_atom_lineage(%{sqlite: s}, n), do: SQLite.edl_atom_lineage(s, n)
    @impl true
    def edl_replace_atoms(%{sqlite: s}, a), do: SQLite.edl_replace_atoms(s, a)
    @impl true
    def edl_entity_lineage(%{sqlite: s}, e), do: SQLite.edl_entity_lineage(s, e)
    @impl true
    def edl_put_entity_lineage(%{sqlite: s}, e, b), do: SQLite.edl_put_entity_lineage(s, e, b)
    @impl true
    def edl_script_owners(%{sqlite: s}), do: SQLite.edl_script_owners(s)
    @impl true
    def edl_sync_entity_scripts(%{sqlite: s}, e), do: SQLite.edl_sync_entity_scripts(s, e)
    @impl true
    def edl_deleted_names(%{sqlite: s}), do: SQLite.edl_deleted_names(s)
    @impl true
    def edl_put_deleted_name(%{sqlite: s}, n, e), do: SQLite.edl_put_deleted_name(s, n, e)
    @impl true
    def edl_delete_deleted_name(%{sqlite: s}, n), do: SQLite.edl_delete_deleted_name(s, n)
    @impl true
    def edl_values(%{sqlite: s}, e), do: SQLite.edl_values(s, e)
    @impl true
    def edl_replace_values(%{sqlite: s}, e, v), do: SQLite.edl_replace_values(s, e, v)
    @impl true
    def engine_ensure(%{sqlite: s}), do: SQLite.engine_ensure(s)
    @impl true
    def engine_world_time(%{sqlite: s}), do: SQLite.engine_world_time(s)
    @impl true
    def engine_put_world_time(%{sqlite: s}, ms), do: SQLite.engine_put_world_time(s, ms)
    @impl true
    def engine_schedule_timer(%{sqlite: s}, t), do: SQLite.engine_schedule_timer(s, t)
    @impl true
    def engine_cancel_timer(%{sqlite: s}, o, sc, n), do: SQLite.engine_cancel_timer(s, o, sc, n)
    @impl true
    def engine_remove_timer(%{sqlite: s}, id), do: SQLite.engine_remove_timer(s, id)
    @impl true
    def engine_restore_timer(%{sqlite: s}, t), do: SQLite.engine_restore_timer(s, t)
    @impl true
    def engine_list_timers(%{sqlite: s}, f), do: SQLite.engine_list_timers(s, f)
    @impl true
    def engine_next_timer_at(%{sqlite: s}), do: SQLite.engine_next_timer_at(s)
    @impl true
    def engine_insert_waiting(%{sqlite: s}, a, i), do: SQLite.engine_insert_waiting(s, a, i)
    @impl true
    def engine_delete_waiting(%{sqlite: s}, id), do: SQLite.engine_delete_waiting(s, id)
    @impl true
    def engine_list_waiting(%{sqlite: s}), do: SQLite.engine_list_waiting(s)
    @impl true
    def engine_take_waiting(%{sqlite: s}), do: SQLite.engine_take_waiting(s)
    @impl true
    def engine_get_receipt(%{sqlite: s}, k), do: SQLite.engine_get_receipt(s, k)
    @impl true
    def engine_put_receipt(%{sqlite: s}, r), do: SQLite.engine_put_receipt(s, r)
    @impl true
    def engine_list_receipts(%{sqlite: s}), do: SQLite.engine_list_receipts(s)
    @impl true
    def engine_prune_receipts(%{sqlite: s}, o), do: SQLite.engine_prune_receipts(s, o)
    @impl true
    def host_collections(%{sqlite: s}), do: SQLite.host_collections(s)
    @impl true
    def host_define_collection(%{sqlite: s}, n, kt), do: SQLite.host_define_collection(s, n, kt)
    @impl true
    def host_get(%{sqlite: s}, c, kt, k), do: SQLite.host_get(s, c, kt, k)
    @impl true
    def host_put(%{sqlite: s}, c, kt, k, v), do: SQLite.host_put(s, c, kt, k, v)
    @impl true
    def host_delete(%{sqlite: s}, c, kt, k), do: SQLite.host_delete(s, c, kt, k)
    @impl true
    def host_scan(%{sqlite: s}, c, kt, o), do: SQLite.host_scan(s, c, kt, o)
    @impl true
    def host_count(%{sqlite: s}, c, kt), do: SQLite.host_count(s, c, kt)
  end

  describe "commit retries with Scripts (ADR 0006)" do
    @tag :tmp_dir
    test "retries a SQLITE_BUSY commit without repeating Script, System, Host input, or output callbacks",
         %{tmp_dir: dir} do
      path = Path.join(dir, "talk_retry.db")

      {:ok, counts} =
        Agent.start_link(fn ->
          %{commit: 0, busy: 0, input: 0, output: 0, script: 0, system: 0, lock: false}
        end)

      {:ok, blocker_ref} = Agent.start_link(fn -> nil end)

      on_commit = fn do_commit ->
        if Agent.get(counts, & &1.lock) do
          blocker = Agent.get(blocker_ref, & &1)
          :ok = SQL.exec!(blocker, "BEGIN")
          _ = SQL.all!(blocker, "SELECT count(*) FROM entities")
        end

        Agent.update(counts, fn c -> %{c | commit: c.commit + 1} end)

        case do_commit.() do
          :ok ->
            :ok

          {:error, _} ->
            Agent.update(counts, fn c -> %{c | busy: c.busy + 1, lock: false} end)
            :ok = SQL.exec!(Agent.get(blocker_ref, & &1), "ROLLBACK")
            Agent.update(counts, fn c -> %{c | commit: c.commit + 1} end)
            do_commit.()
        end
      end

      {:ok, world} = OdgnEcs.open(path, backend: RetryBackend, on_commit: on_commit)
      :ok = SQL.exec!(world.state.sqlite.conn, "PRAGMA journal_mode = DELETE")
      :ok = SQL.exec!(world.state.sqlite.conn, "PRAGMA busy_timeout = 0")
      {:ok, blocker} = Exqlite.Sqlite3.open(path)
      :ok = SQL.exec!(blocker, "PRAGMA busy_timeout = 0")
      Agent.update(blocker_ref, fn _ -> blocker end)

      world =
        Enum.reduce(OdgnEcsTalk.components() ++ @defs, world, fn c, w ->
          elem(OdgnEcs.define(w, c), 1)
        end)

      {:ok, world, _} = OdgnEdl.load(world, @edl)
      bell = OdgnEdl.entity_named(world, "bell")

      {:ok, talk} =
        OdgnEcsTalk.start(world,
          on_show: fn _, _text ->
            Agent.update(counts, fn c -> %{c | script: c.script + 1} end)
          end,
          limits: [fuel_per_run: 5_000],
          capabilities: [&OdgnEcsTalk.Timers.capability/1]
        )

      :ok = OdgnEcsTalk.load_atom_script(talk, "loud", @loud)

      chime = %OdgnEcs.System{
        name: "chime",
        every: 100,
        run: fn _, step ->
          Agent.update(counts, fn c -> %{c | system: c.system + 1} end)
          {:ok, _} = OdgnEcsEngine.deliver(step, %Delivery{to: bell, message: "ring"})
        end
      }

      engine =
        OdgnEcsEngine.new(world, talk,
          systems: [chime],
          output: fn ->
            Agent.update(counts, fn c -> %{c | output: c.output + 1} end)
            :out
          end
        )

      :ok = OdgnEcs.System.arm(world, [chime], 0)

      Agent.update(counts, fn c -> %{c | lock: true} end)

      {{:ok, _}, engine} =
        OdgnEcsEngine.step(engine, fn step ->
          Agent.update(counts, fn c -> %{c | input: c.input + 1} end)
          {:ok, _} = OdgnEcsEngine.deliver(step, %Delivery{to: bell, message: "ring"})
        end)

      assert Agent.get(counts, &Map.take(&1, [:commit, :busy, :input, :output, :script, :system])) ==
               %{commit: 2, busy: 1, input: 1, output: 1, script: 1, system: 0}

      Agent.update(counts, fn c -> %{c | commit: 0, busy: 0, output: 0, lock: true} end)
      _engine = OdgnEcsEngine.advance(engine, 100)

      assert Agent.get(counts, &Map.take(&1, [:commit, :busy, :input, :output, :script, :system])) ==
               %{commit: 2, busy: 1, input: 1, output: 1, script: 2, system: 1}

      :ok = Exqlite.Sqlite3.close(blocker)
      :ok = OdgnEcs.close(world)
    end
  end

  describe "exclusive pumping and Fuel Slices" do
    test "disables Fuel Slices while retaining per-Run fuel limits" do
      {:ok, world} = OdgnEcs.open(":memory:")

      world =
        Enum.reduce(OdgnEcsTalk.components() ++ @defs, world, fn c, w ->
          elem(OdgnEcs.define(w, c), 1)
        end)

      {:ok, world, _} = OdgnEdl.load(world, "atom worker {}\nentity bot: worker {}\n")
      bot = OdgnEdl.entity_named(world, "bot")

      source = """
      on work
        put 0 into i
        repeat 3000 times
          put i + 1 into i
        end repeat
        return i
      end work
      """

      {:ok, talk} = OdgnEcsTalk.start(world, limits: [fuel_per_run: 100_000])
      :ok = OdgnEcsTalk.load_atom_script(talk, "worker", source)
      now = ~U[2000-01-01 00:00:00Z]

      {:ok, p} = OdgnEcsTalk.request(talk, bot, "work", [], now)
      {:ok, res} = OdgnEcsTalk.pump(talk, now)
      assert res.state == "idle"
      assert {:replied, 3000} = OdgnEcsTalk.outcome(p)

      # Per-Run limit is still enforced
      {:ok, limited} = OdgnEcsTalk.start(world, limits: [fuel_per_run: 500])
      :ok = OdgnEcsTalk.load_atom_script(limited, "worker", source)
      {:ok, p2} = OdgnEcsTalk.request(limited, bot, "work", [], now)
      {:ok, _} = OdgnEcsTalk.pump(limited, now)
      assert {:failed, _} = OdgnEcsTalk.outcome(p2)

      :ok = OdgnEcs.close(world)
    end
  end

  describe "entity ID reuse safety" do
    test "prevents an existing Script Group from seeing a replacement across resolve, Elements, find, properties, and dispatch" do
      {:ok, world} = OdgnEcs.open(":memory:")

      world =
        Enum.reduce(OdgnEcsTalk.components() ++ @defs, world, fn c, w ->
          elem(OdgnEcs.define(w, c), 1)
        end)

      {:ok, world, _} =
        OdgnEdl.load(
          world,
          """
          atom loud {}
          entity hall { meta { props: { id: "hall" } } }
          entity bell: loud { meta { props: { id: "bell" } } location { in: $hall } }
          """
        )

      hall = OdgnEdl.entity_named(world, "hall")
      bell = OdgnEdl.entity_named(world, "bell")
      now = ~U[2000-01-01 00:00:00Z]

      check_script = """
      on check eid
        ask world to resolve eid
        if it is nothing then
          return "gone"
        end if
        return "alive"
      end check

      on count_elements
        return the number of elements of the target
      end count_elements

      on find_meta
        ask world to find the target, "meta"
        return the length of it
      end find_meta

      on try_change thing
        change thing, "meta", { props: { id: "mutated" } }
        return "changed"
      end try_change

      on read_id eid
        ask world to resolve eid
        if it is nothing then
          return "gone"
        end if
        put the meta of it into m
        put the props of m into p
        return the id of p
      end read_id
      """

      {:ok, talk} = OdgnEcsTalk.start(world)
      :ok = OdgnEcsTalk.load_atom_script(talk, "loud", check_script)
      :ok = OdgnEcsTalk.load_entity_script(talk, hall, check_script)
      engine = OdgnEcsEngine.new(world, talk)
      old_bell_handle = OdgnEcsTalk.handle(talk, bell)

      # Step 1: delete bell and reuse its ID (placed back inside hall) inside an open Step that rolls back
      {{:error, %RuntimeError{message: "rollback reuse"}}, engine} =
        OdgnEcsEngine.step(engine, fn step ->
          :ok = OdgnEcs.delete(step.world, bell)
          :ok = OdgnEcs.restore_entity(step.world, bell)
          :ok = OdgnEcs.put(step.world, bell, "meta", %{"props" => %{"id" => "replacement"}})
          :ok = OdgnEcs.put(step.world, bell, "location", %{"in" => hall})

          {:ok, p_resolve} = OdgnEcsTalk.request(talk, hall, "check", [bell], now)
          {:ok, p_count} = OdgnEcsTalk.request(talk, hall, "count_elements", [], now)
          {:ok, p_find} = OdgnEcsTalk.request(talk, hall, "find_meta", [], now)
          {:ok, p_change} = OdgnEcsTalk.request(talk, hall, "try_change", [old_bell_handle], now)
          {:ok, _} = OdgnEcsTalk.pump(talk, now)

          assert {:replied, "gone"} = OdgnEcsTalk.outcome(p_resolve)
          assert {:replied, 0} = OdgnEcsTalk.outcome(p_count)
          assert {:replied, 0} = OdgnEcsTalk.outcome(p_find)
          assert {:failed, _} = OdgnEcsTalk.outcome(p_change)
          assert_raise ArgumentError, ~r/was replaced/, fn -> OdgnEcsTalk.handle(talk, bell) end
          raise "rollback reuse"
        end)

      # After rollback, original bell is alive again on the existing Group
      {{:ok, %{result: [{:replied, "bell"}, {:replied, 1}]}}, engine} =
        OdgnEcsEngine.step(engine, fn _step ->
          {:ok, p_id} = OdgnEcsTalk.request(talk, hall, "read_id", [bell], now)
          {:ok, p_count} = OdgnEcsTalk.request(talk, hall, "count_elements", [], now)
          {:ok, _} = OdgnEcsTalk.pump(talk, now)
          [OdgnEcsTalk.outcome(p_id), OdgnEcsTalk.outcome(p_count)]
        end)

      # Step 2: commit deletion + replacement reusing bell's ID
      {{:ok, _}, _engine} =
        OdgnEcsEngine.step(engine, fn step ->
          :ok = OdgnEcs.delete(step.world, bell)
          :ok = OdgnEcs.restore_entity(step.world, bell)
          :ok = OdgnEcs.put(step.world, bell, "meta", %{"props" => %{"id" => "replacement"}})
          :ok = OdgnEcs.put(step.world, bell, "location", %{"in" => hall})
        end)

      assert_raise ArgumentError, ~r/was replaced/, fn -> OdgnEcsTalk.handle(talk, bell) end

      # A fresh adapter opened against committed state sees the replacement's own data
      {:ok, fresh} = OdgnEcsTalk.start(world)
      :ok = OdgnEcsTalk.load_entity_script(fresh, hall, check_script)
      {:ok, p_fresh} = OdgnEcsTalk.request(fresh, hall, "read_id", [bell], now)
      {:ok, _} = OdgnEcsTalk.pump(fresh, now)
      assert {:replied, "replacement"} = OdgnEcsTalk.outcome(p_fresh)

      :ok = OdgnEcs.close(world)
    end

    test "the same Group can take fresh Handles after rollback and deletion while another Request waits" do
      %{talk: talk, world: world} = engine = engine()
      test = self()

      {{:ok, %{result: :waiting}}, engine} =
        OdgnEcsEngine.step(engine, fn step ->
          OdgnEcsEngine.ask(
            step,
            %{to_bell(engine, "slow") | asks: :request},
            %{actor: bell(engine), input: "slow"},
            fn _, outcome -> send(test, {:answered, outcome}) end
          )
        end)

      create = fn step ->
        {:ok, id} = OdgnEcs.create(step.world)
        assert OdgnEcsTalk.handle(talk, id).id == to_string(id)
        id
      end

      {{:ok, %{result: refused}}, engine} =
        OdgnEcsEngine.step(engine, fn step ->
          :ok = OdgnEcs.savepoint(world, "place")
          id = create.(step)
          :ok = OdgnEcs.rollback_to(world, "place")
          id
        end)

      {{:ok, %{result: placed}}, engine} = OdgnEcsEngine.step(engine, create)
      assert placed == refused + 1
      {{:ok, _}, engine} = OdgnEcsEngine.step(engine, fn _ -> OdgnEcs.delete(world, placed) end)
      {{:ok, %{result: next}}, engine} = OdgnEcsEngine.step(engine, create)
      assert next == placed + 1
      assert_raise ArgumentError, ~r/object gone/, fn -> OdgnEcsTalk.handle(talk, placed) end
      engine = OdgnEcsEngine.advance(engine, 2_000)
      assert_received {:answered, {:replied, "done"}}
      assert waiting_rows(engine) == []
    end

    test "a Handle taken during a rolled-back creation never matches a later entity reusing that ID" do
      {:ok, world} = OdgnEcs.open(":memory:")
      {:ok, talk} = OdgnEcsTalk.start(world)
      engine = OdgnEcsEngine.new(world, talk)
      {:ok, ref} = Agent.start_link(fn -> nil end)

      {{:error, %RuntimeError{message: "abort creation"}}, _engine} =
        OdgnEcsEngine.step(engine, fn step ->
          {:ok, eid} = OdgnEcs.create(step.world)
          Agent.update(ref, fn _ -> eid end)
          _ = OdgnEcsTalk.handle(talk, eid)
          raise "abort creation"
        end)

      rolled_back_id = Agent.get(ref, & &1)
      :ok = OdgnEcs.begin(world)
      :ok = OdgnEcs.rollback(world)
      :ok = OdgnEcs.restore_entity(world, rolled_back_id)

      assert_raise ArgumentError, ~r/was replaced/, fn ->
        OdgnEcsTalk.handle(talk, rolled_back_id)
      end

      :ok = OdgnEcs.close(world)
    end

    test "releasing an outer savepoint with an inner savepoint open preserves the earliest generation on rollback" do
      {:ok, world} = OdgnEcs.open(":memory:")
      {:ok, eid} = OdgnEcs.create(world)
      {:ok, orig_gen} = OdgnEcs.entity_generation(world, eid)

      :ok = OdgnEcs.begin(world)
      :ok = OdgnEcs.savepoint(world, "a")
      :ok = OdgnEcs.delete(world, eid)
      :ok = OdgnEcs.restore_entity(world, eid)

      :ok = OdgnEcs.savepoint(world, "b")
      :ok = OdgnEcs.delete(world, eid)
      :ok = OdgnEcs.restore_entity(world, eid)

      :ok = OdgnEcs.release(world, "a")
      :ok = OdgnEcs.rollback(world)

      assert {:ok, ^orig_gen} = OdgnEcs.entity_generation(world, eid)
      :ok = OdgnEcs.close(world)
    end

    test "fails closed when World generation state is lost after opener exits" do
      world = Task.async(fn -> elem(OdgnEcs.open(":memory:"), 1) end) |> Task.await()
      assert :error = OdgnEcs.entity_generation(world, 1)

      {:ok, talk} = OdgnEcsTalk.start(world)

      assert_raise ArgumentError, ~r/generation state is unavailable/, fn ->
        OdgnEcsTalk.handle(talk, 1)
      end

      :ok = OdgnEcs.close(world)
    end
  end

  defp waiting_rows(engine) do
    for [actor, input] <-
          SQL.all!(
            OdgnEcs.SQLite.conn!(engine.world),
            "SELECT actor, input FROM ecs_engine_waiting ORDER BY id"
          ),
        do: %{actor: actor, input: input}
  end

  describe "Receiver lifetimes" do
    @now ~U[2000-01-01 00:00:00Z]
    test "rollback permits explicit reuse if no Handle was taken" do
      %{talk: talk, world: world} = engine()
      :ok = OdgnEcs.begin(world)
      :ok = OdgnEcs.savepoint(world, "inner")
      {:ok, id} = OdgnEcs.create(world)
      :ok = OdgnEcs.rollback_to(world, "inner")
      :ok = OdgnEcs.restore_entity(world, id)
      :ok = OdgnEcs.rollback(world)
      :ok = OdgnEcs.restore_entity(world, id)
      assert OdgnEcsTalk.handle(talk, id).id == to_string(id)
    end

    test "closing detaches only that Group and preserves a supplied owner" do
      {:ok, world} = OdgnEcs.open()
      {:ok, owner} = NorthTalk.start_link(drive: :manual, fuel_slice: 0)
      {:ok, first} = OdgnEcsTalk.start(world, owner: owner)
      {:ok, second} = OdgnEcsTalk.start(world)
      :ok = OdgnEcsTalk.close(first)
      assert Process.alive?(owner)
      assert :ets.info(first.table) == :undefined
      assert [{_, _, _}] = :ets.lookup_element(world.cache, :entity_listeners, 2)
      {:ok, id} = OdgnEcs.create(world)
      assert OdgnEcsTalk.handle(second, id).id == to_string(id)
      :ok = OdgnEcsTalk.close(second)
      refute Process.alive?(second.owner)
      assert [] == :ets.lookup_element(world.cache, :entity_listeners, 2)
      :ok = NorthTalk.close(owner)
    end

    test "a live Group sees Entities restored into an empty World" do
      {:ok, source} = OdgnEcs.open()
      {:ok, id} = OdgnEcs.create(source)
      {:ok, snapshot} = OdgnEcs.snapshot(source)
      {:ok, dest} = OdgnEcs.open()
      {:ok, talk} = OdgnEcsTalk.start(dest)
      {:ok, _, _} = OdgnEcs.restore(snapshot, dest, writer_generation: 2)
      assert OdgnEcsTalk.handle(talk, id).id == to_string(id)
      :ok = OdgnEcsTalk.load_entity_script(talk, id, "on peek\n return 1\nend peek")
      assert OdgnEcsTalk.scripted?(talk, id)
    end

    test "a direct Script and IDs without Handles belong to the first creation" do
      %{talk: talk, world: world} = e = engine()
      id = bell(e)
      original = OdgnEcsTalk.handle(talk, id)

      :ok =
        OdgnEcsTalk.load_service_script(talk, "probe", """
        on forward old
          send peek to old and wait
          return it
        end forward

        on probe_old old
          return the meta of old is nothing
        end probe_old
        """)

      :ok =
        OdgnEcsTalk.load_entity_script(
          talk,
          id,
          "on peek\n return the id of the props of the meta of me\nend peek"
        )

      peek = fn ->
        {:ok, p} = OdgnEcsTalk.request(talk, id, "peek", [], @now)
        OdgnEcsTalk.outcome(p)
      end

      assert {:replied, "bell"} = peek.()
      :ok = OdgnEcs.begin(world)
      :ok = OdgnEcs.savepoint(world, "inner")
      :ok = OdgnEcs.delete(world, id)
      :ok = OdgnEcs.restore_entity(world, id)
      :ok = OdgnEcs.release(world, "inner")
      :ok = apply(OdgnEcsTalk, :drop_handle, [talk, id])
      refute OdgnEcsTalk.scripted?(talk, id)
      assert_raise ArgumentError, ~r/object gone/, peek
      :ok = OdgnEcs.rollback(world)
      assert OdgnEcsTalk.handle(talk, id) == original
      assert {:replied, "bell"} = peek.()
      :ok = OdgnEcs.delete(world, id)
      :ok = OdgnEcs.restore_entity(world, id)
      :ok = OdgnEcs.put(world, id, "meta", %{"props" => %{"id" => "replacement"}})
      {:ok, _} = OdgnEcsTalk.pump(talk, @now)
      refute OdgnEcsTalk.scripted?(talk, id)
      assert_raise ArgumentError, ~r/object gone/, peek
      {:ok, read} = OdgnEcsTalk.request_service(talk, "probe", "probe_old", [original], @now)
      assert {:replied, true} = OdgnEcsTalk.outcome(read)
      {:ok, stale} = OdgnEcsTalk.request_service(talk, "probe", "forward", [original], @now)
      {:ok, _} = OdgnEcsTalk.pump_until_idle(talk, @now)

      assert {:failed, %NorthTalk.ScriptError{error: %{"code" => "object gone"}}} =
               OdgnEcsTalk.outcome(stale)

      {:ok, unseen} = OdgnEcs.create(world)
      :ok = OdgnEcs.begin(world)
      :ok = OdgnEcs.delete(world, unseen)
      :ok = OdgnEcs.commit(world)
      :ok = OdgnEcs.restore_entity(world, unseen)
      assert_raise ArgumentError, ~r/object gone/, fn -> OdgnEcsTalk.handle(talk, unseen) end
      {:ok, fresh} = OdgnEcs.create(world)
      assert OdgnEcsTalk.handle(talk, fresh).id == to_string(fresh)
    end

    test "a cascade holds through inner rollback and releases an overdue Request" do
      {:ok, w} = OdgnEcs.open()

      {:ok, w} =
        OdgnEcs.define(w, %Component{
          name: "parent",
          columns: [%Column{name: "ref", type: :eid, on_delete: :cascade, optional: false}]
        })

      {:ok, root} = OdgnEcs.create(w)
      {:ok, child} = OdgnEcs.create(w)
      :ok = OdgnEcs.put(w, child, "parent", %{"ref" => root})
      {:ok, t} = OdgnEcsTalk.start(w)
      :ok = OdgnEcsTalk.load_entity_script(t, child, "on slow\n wait 2 s\n return 42\nend slow")
      {:ok, p} = OdgnEcsTalk.request(t, child, "slow", [], @now)
      :ok = OdgnEcs.begin(w)
      :ok = OdgnEcs.delete(w, root)
      :ok = OdgnEcs.savepoint(w, "inner")
      :ok = OdgnEcs.rollback_to(w, "inner")
      {:ok, _} = OdgnEcsTalk.pump(t, DateTime.add(@now, 3))
      assert :waiting = OdgnEcsTalk.outcome(p)
      :ok = OdgnEcs.rollback(w)
      {:ok, _} = OdgnEcsTalk.pump(t, DateTime.add(@now, 3))
      assert {:replied, 42} = OdgnEcsTalk.outcome(p)
    end

    test "deletion fails outstanding Requests and Decisions and leaves Services running" do
      %{talk: t, world: w} = e = engine()
      id = bell(e)

      :ok =
        OdgnEcsTalk.load_service_script(t, "service", "on slow\n wait 2 s\n return 42\nend slow")

      :ok = OdgnEcsTalk.load_entity_script(t, id, @loud)
      {:ok, service} = OdgnEcsTalk.request_service(t, "service", "slow", [], @now)
      {:ok, request} = OdgnEcsTalk.request(t, id, "slow", [], @now)
      {:ok, decision} = OdgnEcsTalk.decide(t, id, "judge")
      :ok = OdgnEcs.delete(w, id)
      {:ok, _} = OdgnEcsTalk.pump(t, DateTime.add(@now, 3))

      for p <- [request, decision] do
        assert {:failed, %NorthTalk.ScriptError{error: %{"code" => "object gone"}}} =
                 OdgnEcsTalk.outcome(p)
      end

      assert {:replied, 42} = OdgnEcsTalk.outcome(service)
    end

    test "rejects stale nested Handles and numeric References while accepting numeric data" do
      %{talk: t, world: w} = e = engine()
      id = bell(e)
      hall = OdgnEdl.entity_named(w, "hall")
      old = OdgnEcsTalk.handle(t, id)

      :ok =
        OdgnEcsTalk.load_entity_script(t, hall, """
        on link old
          change me, "location", {in: old}
        end link
        on write_data old
          change me, "meta", {props: {ids: [old]}}
        end write_data
        """)

      :ok = OdgnEcs.begin(w)
      :ok = OdgnEcs.delete(w, id)
      :ok = OdgnEcs.restore_entity(w, id)

      for {msg, arg} <- [{"link", old}, {"link", id}, {"write_data", old}] do
        {:ok, p} = OdgnEcsTalk.request(t, hall, msg, [arg], @now)
        assert {:failed, _} = OdgnEcsTalk.outcome(p)
      end

      assert is_nil(OdgnEcs.get(w, hall, "location"))
      {:ok, p} = OdgnEcsTalk.request(t, hall, "write_data", [id], @now)
      assert {:replied, _} = OdgnEcsTalk.outcome(p)
      assert %{"props" => %{"ids" => [^id]}} = OdgnEcs.get(w, hall, "meta")
      :ok = OdgnEcs.rollback(w)
    end

    test "a failed cancellation continuation stops the engine and leaves its row for restart" do
      e = engine()
      id = bell(e)

      {{:ok, _}, e} =
        OdgnEcsEngine.step(e, fn step ->
          OdgnEcsEngine.ask(
            step,
            %{to_bell(e, "slow") | asks: :request},
            %{actor: id, input: "slow"},
            fn _, _ -> raise "continuation failed" end
          )
        end)

      {{:ok, _}, e} = OdgnEcsEngine.step(e, fn step -> OdgnEcs.delete(step.world, id) end)
      assert OdgnEcsEngine.next_deadline(e) == 0

      assert {:engine_stopped, %RuntimeError{message: "continuation failed"}} =
               catch_exit(OdgnEcsEngine.advance(e, 0))

      assert {:engine_stopped, _} = catch_exit(OdgnEcsEngine.advance(e, 1))
      assert [%{actor: ^id, input: "slow"}] = Tables.take_waiting(e.world)
    end
  end

  defmodule MinimalAdapter do
    @behaviour OdgnEcsEngine.Adapter
    defstruct [:world, :inner]
    def deliver(%{inner: t}, e, m, a, o), do: OdgnEcsTalk.deliver(t, e, m, a, o)
    def request(%{inner: t}, e, m, a, n, o), do: OdgnEcsTalk.request(t, e, m, a, n, o)

    def request_service(%{inner: t}, s, m, a, n, o),
      do: OdgnEcsTalk.request_service(t, s, m, a, n, o)

    def decide(%{inner: t}, e, m, a, o), do: OdgnEcsTalk.decide(t, e, m, a, o)
    def decide_service(%{inner: t}, s, m, a, o), do: OdgnEcsTalk.decide_service(t, s, m, a, o)
    def pump_until_idle(%{inner: t}, n, o), do: OdgnEcsTalk.pump_until_idle(t, n, o)
    def outcome(p), do: OdgnEcsTalk.outcome(p)
    def abandon(p), do: OdgnEcsTalk.abandon(p)
    def timer_args(a), do: OdgnEcsTalk.timer_args(a)
  end

  defmodule CountingAdapter do
    @behaviour OdgnEcsEngine.Adapter
    defstruct [:inner, :agent]
    def deliver(%{inner: t}, e, m, a, o), do: OdgnEcsTalk.deliver(t, e, m, a, o)
    def request(%{inner: t}, e, m, a, n, o), do: OdgnEcsTalk.request(t, e, m, a, n, o)

    def request_service(%{inner: t}, s, m, a, n, o),
      do: OdgnEcsTalk.request_service(t, s, m, a, n, o)

    def decide(%{inner: t}, e, m, a, o), do: OdgnEcsTalk.decide(t, e, m, a, o)
    def decide_service(%{inner: t}, s, m, a, o), do: OdgnEcsTalk.decide_service(t, s, m, a, o)
    def pump_until_idle(%{inner: t}, n, o), do: OdgnEcsTalk.pump_until_idle(t, n, o)
    def outcome(p), do: OdgnEcsTalk.outcome(p)
    def abandon(p), do: OdgnEcsTalk.abandon(p)
    def timer_args(a), do: OdgnEcsTalk.timer_args(a)

    def begin_step(%{inner: t, agent: agent}) do
      Agent.update(agent, &%{&1 | begins: &1.begins + 1})
      OdgnEcsTalk.begin_step(t)
    end

    def commit_step(%{inner: t, agent: agent}) do
      Agent.update(agent, &%{&1 | commits: &1.commits + 1})
      OdgnEcsTalk.commit_step(t)
    end

    def rollback_step(%{inner: t, agent: agent}) do
      fail? = Agent.get_and_update(agent, &{&1.fail_cleanup, %{&1 | rollbacks: &1.rollbacks + 1}})
      if fail?, do: {:error, :cleanup_failed}, else: OdgnEcsTalk.rollback_step(t)
    end
  end

  describe "selective rollback" do
    @describetag :selective_rollback
    test "discards queued Delivery, suspended Run, and cross-Script descendant while preserving an older Request on the same Receiver" do
      %{talk: t, world: w} = e = engine()
      id = bell(e)
      hall = OdgnEdl.entity_named(w, "hall")
      test_pid = self()

      :ok =
        OdgnEcsTalk.load_entity_script(t, hall, """
        on child
          wait 500 ms
          show me, "Child leaked."
        end child
        """)

      :ok =
        OdgnEcsTalk.load_entity_script(t, id, """
        on slow
          wait 2 s
          show me, "Slow."
          return "done"
        end slow
        on spawn_and_wait other
          send child to other
          wait 1 s
          show me, "Parent leaked."
        end spawn_and_wait
        on queued_only
          show me, "Queued leaked."
        end queued_only
        """)

      {{:ok, %{result: :waiting}}, e} =
        OdgnEcsEngine.step(e, fn step ->
          OdgnEcsEngine.ask(
            step,
            %{to_bell(e, "slow") | asks: :request},
            %{actor: id, input: "slow"},
            fn _s, outcome -> send(test_pid, {:answered, outcome}) end
          )
        end)

      assert OdgnEcsEngine.next_deadline(e) == 2_000
      assert_received {:step, {:ok, %{output: []}}}

      {{:error, %RuntimeError{message: "rollback selective"}}, e} =
        OdgnEcsEngine.step(e, fn step ->
          {:ok, _} =
            OdgnEcsEngine.deliver(step, %Delivery{
              to: id,
              message: "spawn_and_wait",
              args: [OdgnEcsTalk.handle(t, hall)]
            })

          OdgnEcsEngine.pump(step)
          {:ok, _} = OdgnEcsEngine.deliver(step, %Delivery{to: id, message: "queued_only"})
          raise "rollback selective"
        end)

      assert_received {:step, {:error, _}}
      assert OdgnEcsEngine.next_deadline(e) == 2_000

      e = OdgnEcsEngine.advance(e, 1_000)
      refute_received {:answered, _}
      refute_received {:step, _}
      assert OdgnEcsEngine.next_deadline(e) == 2_000

      e = OdgnEcsEngine.advance(e, 2_000)
      assert_received {:answered, {:replied, "done"}}
      assert_received {:step, {:ok, %{output: ["Slow."]}}}
      assert OdgnEcsEngine.next_deadline(e) == nil

      _e = OdgnEcsEngine.advance(e, 3_000)
      refute_received {:answered, _}
      refute_received {:step, _}
    end

    test "invalid keyed receipt result after Pump discards suspended Run so retry applies effect once" do
      %{talk: t} = e = engine()
      id = bell(e)

      :ok =
        OdgnEcsTalk.load_entity_script(t, id, """
        on later
          wait 1 s
          show me, "Once."
        end later
        """)

      {{:error, _}, e} =
        OdgnEcsEngine.step(
          e,
          [%Delivery{to: id, message: "later"}],
          idempotency_key: "k-1",
          receipt_result: {:not_json}
        )

      assert OdgnEcsEngine.next_deadline(e) == nil
      assert :not_found = OdgnEcsEngine.get_receipt(e, "k-1")
      assert_received {:step, {:error, _}}

      e = OdgnEcsEngine.advance(e, 1_000)
      refute_received {:step, _}

      {{:ok, _}, e} =
        OdgnEcsEngine.step(
          e,
          [%Delivery{to: id, message: "later"}],
          idempotency_key: "k-1",
          receipt_result: "ok"
        )

      assert_received {:step, {:ok, %{output: []}}}
      assert OdgnEcsEngine.next_deadline(e) == 2_000
      _e = OdgnEcsEngine.advance(e, 2_000)
      assert_received {:step, {:ok, %{output: ["Once."]}}}
    end

    test "output callback failure discards new suspended Run while retaining committed Waiting Request" do
      {:ok, flag} = Agent.start_link(fn -> false end)
      test_pid = self()

      e =
        engine(
          output: fn ->
            if Agent.get(flag, & &1), do: raise("output failed"), else: :ok
          end
        )

      %{talk: t, world: w} = e
      id = bell(e)

      :ok =
        OdgnEcsTalk.load_entity_script(t, id, """
        on slow
          wait 2 s
          show me, "Slow."
          return "done"
        end slow
        on leak
          wait 1 s
          show me, "Leaked."
        end leak
        """)

      {{:ok, _}, e} =
        OdgnEcsEngine.step(e, fn step ->
          OdgnEcsEngine.ask(
            step,
            %{to_bell(e, "slow") | asks: :request},
            %{actor: id, input: "slow"},
            fn _s, outcome -> send(test_pid, {:answered, outcome}) end
          )
        end)

      assert OdgnEcsEngine.next_deadline(e) == 2_000

      Agent.update(flag, fn _ -> true end)

      {{:error, %RuntimeError{message: "output failed"}}, e} =
        OdgnEcsEngine.step(e, [%Delivery{to: id, message: "leak"}])

      assert OdgnEcsEngine.next_deadline(e) == 2_000

      Agent.update(flag, fn _ -> false end)
      e = OdgnEcsEngine.advance(e, 1_000)
      assert SQL.all!(OdgnEcs.SQLite.conn!(w), "SELECT text FROM shown") == []

      _e = OdgnEcsEngine.advance(e, 2_000)
      assert_received {:answered, {:replied, "done"}}
      assert SQL.all!(OdgnEcs.SQLite.conn!(w), "SELECT text FROM shown") == [["Slow."]]
    end

    test "deduplicated Steps do not open a scope, unconfirmed rollback stops the engine, and minimal/no-adapter engines stay compatible" do
      %{talk: inner, world: w} = e = engine()
      id = bell(e)

      {:ok, agent} =
        Agent.start_link(fn -> %{begins: 0, commits: 0, rollbacks: 0, fail_cleanup: false} end)

      wrapped = %CountingAdapter{inner: inner, agent: agent}
      ce = OdgnEcsEngine.new(w, wrapped)

      {{:ok, _}, ce} = OdgnEcsEngine.step(ce, [], idempotency_key: "dup-1")
      assert %{begins: 1, commits: 1, rollbacks: 0} = Agent.get(agent, & &1)

      {{:ok, %{deduplicated: true}}, ce} = OdgnEcsEngine.step(ce, [], idempotency_key: "dup-1")
      assert %{begins: 1, commits: 1, rollbacks: 0} = Agent.get(agent, & &1)

      Agent.update(agent, &%{&1 | fail_cleanup: true})

      assert {:engine_stopped, :cleanup_failed} =
               catch_exit(
                 OdgnEcsEngine.step(ce, fn step ->
                   {:ok, _} = OdgnEcsEngine.deliver(step, %Delivery{to: id, message: "ring"})
                   raise "step failed"
                 end)
               )

      assert OdgnEcsEngine.stopped?(ce) == true
      assert {:engine_stopped, :cleanup_failed} = catch_exit(OdgnEcsEngine.step(ce, []))

      # Minimal adapter without optional lifecycle callbacks keeps Pump deadline after rollback
      %{talk: bare_talk, world: bare_w} = bare = engine()
      bare_id = bell(bare)

      :ok =
        OdgnEcsTalk.load_entity_script(bare_talk, bare_id, """
        on later
          wait 1 s
          show me, "Hookless resumed."
        end later
        """)

      min_e =
        OdgnEcsEngine.new(
          bare_w,
          %MinimalAdapter{world: bare_w, inner: bare_talk},
          output: bare.output,
          on_step: bare.on_step
        )

      {{:ok, _}, min_e} = OdgnEcsEngine.step(min_e, [])
      assert_received {:step, {:ok, %{output: []}}}

      {{:error, _}, min_e} =
        OdgnEcsEngine.step(min_e, fn step ->
          {:ok, _} = OdgnEcsEngine.deliver(step, %Delivery{to: bare_id, message: "later"})
          OdgnEcsEngine.pump(step)
          raise "recoverable"
        end)

      assert_received {:step, {:error, _}}
      assert OdgnEcsEngine.next_deadline(min_e) == 1_000
      min_e = OdgnEcsEngine.advance(min_e, 1_000)
      assert_received {:step, {:ok, %{output: ["Hookless resumed."]}}}
      {{:ok, _}, _} = OdgnEcsEngine.step(min_e, [])

      {:ok, mem_w} = OdgnEcs.open()
      no_a = OdgnEcsEngine.new(mem_w)
      {{:ok, _}, no_a} = OdgnEcsEngine.step(no_a, [])
      {{:error, _}, no_a} = OdgnEcsEngine.step(no_a, fn _ -> raise "no adapter" end)
      {{:ok, _}, _} = OdgnEcsEngine.step(no_a, [])
      :ok = OdgnEcs.close(mem_w)
    end
  end
end
