defmodule OdgnEcsEngine.HostTest do
  use ExUnit.Case, async: true
  alias OdgnEcsEngine.{Delivery, Tables, Timers}

  defmodule FakeAdapter do
    @behaviour OdgnEcsEngine.Adapter
    defstruct [:world, :state]

    def new(world) do
      {:ok, agent} = Agent.start_link(fn -> %{next: 0, outcomes: %{}} end)
      %__MODULE__{world: world, state: agent}
    end

    def reply(%__MODULE__{state: agent}, value, id \\ nil) do
      Agent.update(agent, fn %{outcomes: outcomes} = s ->
        target =
          id ||
            outcomes
            |> Enum.sort_by(&elem(&1, 0))
            |> Enum.find_value(fn {k, v} -> if v == :waiting, do: k end)

        if target, do: %{s | outcomes: Map.put(outcomes, target, {:replied, value})}, else: s
      end)
    end

    defp start_request(%__MODULE__{state: agent}) do
      id =
        Agent.get_and_update(agent, fn %{next: n, outcomes: outcomes} ->
          id = n + 1
          {id, %{next: id, outcomes: Map.put(outcomes, id, :waiting)}}
        end)

      {:ok, {agent, id}}
    end

    @impl true
    def deliver(_talk, _eid, _msg, _args, _opts), do: {:ok, "d-1"}

    @impl true
    def request(talk, _eid, _msg, _args, _now, _opts), do: start_request(talk)

    @impl true
    def request_service(talk, _svc, _msg, _args, _now, _opts), do: start_request(talk)

    @impl true
    def decide(talk, _eid, _msg, _args, _opts), do: start_request(talk)

    @impl true
    def decide_service(talk, _svc, _msg, _args, _opts), do: start_request(talk)

    @impl true
    def pump_until_idle(_talk, _now, _opts), do: {:ok, nil}

    @impl true
    def outcome({agent, id}), do: Agent.get(agent, &Map.fetch!(&1.outcomes, id))

    @impl true
    def abandon(_pending), do: :ok

    @impl true
    def timer_args(_json), do: []
  end

  defp open_backend(:sqlite), do: OdgnEcs.open(":memory:")

  defp open_backend(:portable) do
    OdgnEcs.open(":memory:", backend: OdgnEcs.PortableBackend)
  end

  test "a Script timer survives a Step without an adapter" do
    {:ok, world} = OdgnEcs.open(":memory:")
    {:ok, owner} = OdgnEcs.create(world)
    test = self()
    engine = OdgnEcsEngine.new(world, nil, on_step: &send(test, &1))

    :ok =
      Timers.schedule(world, %{
        owner: owner,
        script: "bell",
        name: "ring",
        at: OdgnEcsEngine.instant_us(1),
        message: "ring"
      })

    OdgnEcsEngine.advance(engine, 1)
    assert_received {:error, %ArgumentError{message: "Delivery requires an adapter"}}
    assert [%{"args" => "[]", "owner" => ^owner}] = Timers.all(world)
  end

  describe "advance/2" do
    test "runs due timers, earliest first, then Systems, each as a Step" do
      test = self()

      system = %OdgnEcs.System{
        name: "chime",
        every: 1_000,
        run: fn _, step -> send(test, {:ran, :chime, step.now}) end
      }

      {:ok, world} = OdgnEcs.open(":memory:")
      {:ok, world} = OdgnEdl.build(world, "entity bell {}")

      engine =
        OdgnEcsEngine.new(world,
          systems: [system],
          timers: %{
            "host:test" => fn step, timer ->
              Timers.remove(step.world, timer)
              send(test, {:ran, timer["name"], step.now})
            end
          }
        )

      bell = OdgnEdl.entity_named(world, "bell")
      :ok = OdgnEcs.System.arm(engine.world, [system], 0)

      for {name, ms} <- [{"late", 900}, {"early", 800}],
          do:
            :ok =
              Timers.schedule(engine.world, %{
                owner: bell,
                script: "host:test",
                name: name,
                at: OdgnEcsEngine.instant_us(ms),
                message: name
              })

      assert OdgnEcsEngine.next_deadline(engine) == 800

      engine = OdgnEcsEngine.advance(engine, 1_000)

      assert collect() == [{"early", 1_000}, {"late", 1_000}, {:chime, 1_000}]
      assert OdgnEcsEngine.next_deadline(engine) == 2_000
      assert Tables.world_time(engine.world) == 1_000
    end
  end

  for kind <- [:sqlite, :portable] do
    describe "engine store contract (#{kind})" do
      test "skips a due timer cancelled or replaced earlier in the same advance" do
        {:ok, world} = open_backend(unquote(kind))
        {:ok, a} = OdgnEcs.create(world)
        {:ok, b} = OdgnEcs.create(world)
        test = self()

        engine =
          OdgnEcsEngine.new(world,
            timers: %{
              "host" => fn step, timer ->
                Timers.remove(step.world, timer)
                send(test, {:ran, timer["name"], step.now})

                if timer["name"] == "first" do
                  :ok = Timers.cancel(step.world, a, "host", "cancelled")

                  # Replace `replaced` with identical payload and due time;
                  # monotonic timer IDs ensure the new row is not mistaken for
                  # the pre-advance row.
                  :ok =
                    Timers.schedule(step.world, %{
                      owner: a,
                      script: "host",
                      name: "replaced",
                      at: OdgnEcsEngine.instant_us(200),
                      message: "replaced"
                    })

                  # Delete `b` so its due timer cascades away before firing
                  :ok = OdgnEcs.delete(step.world, b)

                  # Schedule a brand-new already-due timer; waits for next advance
                  :ok =
                    Timers.schedule(step.world, %{
                      owner: a,
                      script: "host",
                      name: "late-arrival",
                      at: OdgnEcsEngine.instant_us(150),
                      message: "late-arrival"
                    })
                end
              end
            }
          )

        for {owner, name, ms} <- [
              {a, "first", 100},
              {a, "cancelled", 200},
              {a, "replaced", 200},
              {b, "doomed", 250}
            ] do
          :ok =
            Timers.schedule(world, %{
              owner: owner,
              script: "host",
              name: name,
              at: OdgnEcsEngine.instant_us(ms),
              message: name
            })
        end

        engine = OdgnEcsEngine.advance(engine, 300)
        assert collect() == [{"first", 300}]

        assert Enum.map(Timers.all(world), & &1["name"]) == ["replaced", "late-arrival"]

        OdgnEcsEngine.advance(engine, 300)
        assert collect() == [{"late-arrival", 300}, {"replaced", 300}]
        assert Timers.all(world) == []
      end

      test "World time rolls back on failed step(at:) but persists on advance/2" do
        {:ok, world} = open_backend(unquote(kind))
        {:ok, owner} = OdgnEcs.create(world)

        engine =
          OdgnEcsEngine.new(world,
            timers: %{"host" => fn _step, _timer -> raise "timer boom" end}
          )

        {{:error, _}, engine} =
          OdgnEcsEngine.step(engine, fn _step -> raise "step boom" end, at: 500)

        assert Tables.world_time(world) == 0
        assert OdgnEcsEngine.world_time(engine) == 500

        {{:ok, out}, engine} = OdgnEcsEngine.step(engine, fn step -> step.now end)
        assert out.result == 500
        assert out.world_time == 500
        assert Tables.world_time(world) == 500

        :ok =
          Timers.schedule(world, %{
            owner: owner,
            script: "host",
            name: "fail",
            at: OdgnEcsEngine.instant_us(700),
            message: "fail"
          })

        engine = OdgnEcsEngine.advance(engine, 800)
        assert Tables.world_time(world) == 800
        assert OdgnEcsEngine.world_time(engine) == 800
      end

      test "pre-commit output error rolls back and continues; post-commit on_step error preserves commit" do
        {:ok, world} = open_backend(unquote(kind))

        {:ok, world} =
          OdgnEcs.define(world, %OdgnEcs.Component{
            name: "counter",
            columns: [%OdgnEcs.Column{name: "n", type: :int}]
          })

        {:ok, eid} = OdgnEcs.create(world)
        :ok = OdgnEcs.put(world, eid, "counter", %{"n" => 0})

        {:ok, flags} = Agent.start_link(fn -> %{fail_output: true, fail_on_step: false} end)

        engine =
          OdgnEcsEngine.new(world,
            output: fn ->
              if Agent.get(flags, & &1.fail_output), do: raise("pre-commit output failed")
              :ok
            end,
            on_step: fn
              {:ok, _} ->
                if Agent.get(flags, & &1.fail_on_step), do: raise("post-commit hook failed")

              _ ->
                :ok
            end
          )

        {{:error, %RuntimeError{message: "pre-commit output failed"}}, engine} =
          OdgnEcsEngine.step(engine, fn step ->
            :ok = OdgnEcs.put(step.world, eid, "counter", %{"n" => 1})
          end)

        refute OdgnEcsEngine.stopped?(engine)
        assert OdgnEcs.get(world, eid, "counter") == %{"n" => 0}

        Agent.update(flags, fn _ -> %{fail_output: false, fail_on_step: true} end)

        assert_raise RuntimeError, "post-commit hook failed", fn ->
          OdgnEcsEngine.step(engine, fn step ->
            :ok = OdgnEcs.put(step.world, eid, "counter", %{"n" => 2})
          end)
        end

        refute OdgnEcsEngine.stopped?(engine)
        assert OdgnEcs.get(world, eid, "counter") == %{"n" => 2}
      end

      test "failed continuation after consuming a committed Waiting input keeps row and stops engine" do
        {:ok, world} = open_backend(unquote(kind))

        {:ok, world} =
          OdgnEcs.define(world, %OdgnEcs.Component{
            name: "note",
            columns: [%OdgnEcs.Column{name: "text", type: :string}]
          })

        {:ok, actor} = OdgnEcs.create(world)
        talk = FakeAdapter.new(world)
        engine = OdgnEcsEngine.new(world, talk)

        {{:ok, _}, engine} =
          OdgnEcsEngine.step(engine, fn step ->
            OdgnEcsEngine.ask(
              step,
              %Delivery{to: actor, message: "ping", asks: :request},
              %{actor: actor, input: "hello"},
              fn _step, _outcome -> raise "continuation boom" end
            )
          end)

        refute OdgnEcsEngine.stopped?(engine)

        # Ordinary Step failure while the Waiting input is still unanswered keeps engine running
        {{:error, _}, engine} =
          OdgnEcsEngine.step(engine, fn _step -> raise "unrelated step failure" end)

        refute OdgnEcsEngine.stopped?(engine)

        # Keep a stale copy of the struct to prove ETS-backed stop blocks it too
        stale = engine

        reason =
          catch_exit(
            OdgnEcsEngine.step(engine, fn step ->
              :ok = OdgnEcs.put(step.world, actor, "note", %{"text" => "should rollback"})
              FakeAdapter.reply(talk, "pong")
            end)
          )

        assert {:engine_stopped, %RuntimeError{message: "continuation boom"}} = reason
        assert OdgnEcsEngine.stopped?(engine)
        assert OdgnEcsEngine.stopped?(stale)
        assert OdgnEcs.get(world, actor, "note") == nil

        assert {:engine_stopped, _} = catch_exit(OdgnEcsEngine.step(stale, fn _ -> :ok end))
        assert {:engine_stopped, _} = catch_exit(OdgnEcsEngine.advance(stale, 100))

        # Fresh restart sees the retained Waiting row as abandoned
        assert Tables.take_waiting(world) == [%{actor: actor, input: "hello"}]
      end

      test "persists Waiting inputs created by continuations before commit" do
        {:ok, world} = open_backend(unquote(kind))
        {:ok, actor} = OdgnEcs.create(world)
        talk = FakeAdapter.new(world)
        engine = OdgnEcsEngine.new(world, talk)

        {{:ok, _}, engine} =
          OdgnEcsEngine.step(engine, fn step ->
            OdgnEcsEngine.ask(
              step,
              %Delivery{to: actor, message: "a", asks: :request},
              %{actor: actor, input: "wait-a"},
              fn s, _ ->
                OdgnEcsEngine.ask(
                  s,
                  %Delivery{to: actor, message: "b", asks: :request},
                  %{actor: actor, input: "wait-b"},
                  fn _s2, _ -> raise "b continuation boom" end
                )
              end
            )
          end)

        {{:ok, _}, engine} =
          OdgnEcsEngine.step(engine, fn _step -> FakeAdapter.reply(talk, "from-a") end)

        refute OdgnEcsEngine.stopped?(engine)

        reason =
          catch_exit(
            OdgnEcsEngine.step(engine, fn _step -> FakeAdapter.reply(talk, "from-b") end)
          )

        assert {:engine_stopped, %RuntimeError{message: "b continuation boom"}} = reason
        assert OdgnEcsEngine.stopped?(engine)
        assert Tables.take_waiting(world) == [%{actor: actor, input: "wait-b"}]
      end
    end
  end

  describe "engine store edge cases and commit semantics (ADR 0006)" do
    @tag :tmp_dir
    test "reopening seeds allocation from the largest surviving Entity ID before any deletion", %{
      tmp_dir: dir
    } do
      path = Path.join(dir, "entities.db")
      {:ok, first} = OdgnEcs.open(path)
      {:ok, kept} = OdgnEcs.create(first)
      {:ok, deleted} = OdgnEcs.create(first)
      :ok = OdgnEcs.delete(first, deleted)
      :ok = OdgnEcs.close(first)
      {:ok, reopened} = OdgnEcs.open(path)
      :ok = OdgnEcs.delete(reopened, kept)
      assert {:ok, ^deleted} = OdgnEcs.create(reopened)
      :ok = OdgnEcs.close(reopened)
    end

    @tag :tmp_dir
    test "seeds timer ID counter on reopen so cancelling B and scheduling C never reuses B id",
         %{tmp_dir: dir} do
      path = Path.join(dir, "timers.db")
      {:ok, w1} = OdgnEcs.open(path)
      {:ok, owner} = OdgnEcs.create(w1)

      for {name, ms} <- [{"a", 100}, {"b", 200}] do
        :ok =
          Timers.schedule(w1, %{
            owner: owner,
            script: "host",
            name: name,
            at: OdgnEcsEngine.instant_us(ms),
            message: name
          })
      end

      :ok = OdgnEcs.close(w1)

      {:ok, w2} = OdgnEcs.open(path)
      test = self()

      engine =
        OdgnEcsEngine.new(w2,
          timers: %{
            "host" => fn step, timer ->
              send(test, {:ran, timer["name"], step.now})

              if timer["name"] == "a" do
                :ok = Timers.cancel(step.world, owner, "host", "b")

                :ok =
                  Timers.schedule(step.world, %{
                    owner: owner,
                    script: "host",
                    name: "c",
                    at: OdgnEcsEngine.instant_us(500),
                    message: "c"
                  })
              end

              Timers.remove(step.world, timer)
            end
          }
        )

      engine = OdgnEcsEngine.advance(engine, 300)
      assert collect() == [{"a", 300}]
      assert [%{"name" => "c", "id" => 3}] = Timers.all(w2)

      _engine = OdgnEcsEngine.advance(engine, 600)
      assert collect() == [{"c", 600}]
      assert Timers.all(w2) == []
      :ok = OdgnEcs.close(w2)
    end

    test "rolls back transaction if Step setup put_world_time raises" do
      {:ok, flag} = Agent.start_link(fn -> true end)

      on_put = fn ms, put ->
        if Agent.get_and_update(flag, &{&1, false}) do
          raise "setup put_world_time failed"
        else
          put.(ms)
        end
      end

      {:ok, world} =
        OdgnEcs.open(":memory:", backend: OdgnEcs.PortableBackend, on_put_world_time: on_put)

      engine = OdgnEcsEngine.new(world)

      {{:error, %RuntimeError{message: "setup put_world_time failed"}}, engine} =
        OdgnEcsEngine.step(engine, fn _ -> :first end)

      refute OdgnEcsEngine.stopped?(engine)

      {{:ok, %{result: :second}}, _engine} = OdgnEcsEngine.step(engine, fn _ -> :second end)
    end

    test "marks engine stopped on exit from backend commit and blocks stale struct copies" do
      on_commit = fn do_commit ->
        :ok = do_commit.()
        exit(:timeout)
      end

      {:ok, world} =
        OdgnEcs.open(":memory:", backend: OdgnEcs.PortableBackend, on_commit: on_commit)

      engine = OdgnEcsEngine.new(world)
      stale = engine

      assert :timeout ==
               catch_exit(OdgnEcsEngine.step(engine, fn _ -> :ok end, at: 42))

      assert OdgnEcsEngine.stopped?(engine)
      assert OdgnEcsEngine.stopped?(stale)

      assert {:engine_stopped, {:exit, :timeout}} ==
               catch_exit(OdgnEcsEngine.step(stale, fn _ -> :ok end))
    end

    @tag :tmp_dir
    test "backend storage retry succeeds without repeating application code or output callback",
         %{tmp_dir: dir} do
      path = Path.join(dir, "retry.db")

      {:ok, counts} =
        Agent.start_link(fn ->
          %{commit: 0, busy: 0, input: 0, output: 0, system: 0, lock: false}
        end)

      {:ok, blocker_ref} = Agent.start_link(fn -> nil end)

      on_commit = fn do_commit ->
        if Agent.get(counts, & &1.lock) do
          blocker = Agent.get(blocker_ref, & &1)
          :ok = OdgnEcs.SQL.exec!(blocker, "BEGIN")
          _ = OdgnEcs.SQL.all!(blocker, "SELECT count(*) FROM entities")
        end

        Agent.update(counts, fn c -> %{c | commit: c.commit + 1} end)

        case do_commit.() do
          :ok ->
            :ok

          {:error, _} ->
            Agent.update(counts, fn c -> %{c | busy: c.busy + 1, lock: false} end)
            :ok = OdgnEcs.SQL.exec!(Agent.get(blocker_ref, & &1), "ROLLBACK")
            Agent.update(counts, fn c -> %{c | commit: c.commit + 1} end)
            do_commit.()
        end
      end

      {:ok, world} =
        OdgnEcs.open(path, backend: OdgnEcs.PortableBackend, on_commit: on_commit)

      # Rollback journal mode allows a second connection's SHARED read lock to
      # cause a genuine SQLITE_BUSY on COMMIT while leaving the staged
      # transaction open for retry.
      :ok = OdgnEcs.SQL.exec!(world.state.sqlite.conn, "PRAGMA journal_mode = DELETE")
      :ok = OdgnEcs.SQL.exec!(world.state.sqlite.conn, "PRAGMA busy_timeout = 0")
      {:ok, blocker} = Exqlite.Sqlite3.open(path)
      :ok = OdgnEcs.SQL.exec!(blocker, "PRAGMA busy_timeout = 0")
      Agent.update(blocker_ref, fn _ -> blocker end)

      {:ok, world} =
        OdgnEcs.define(world, %OdgnEcs.Component{
          name: "counter",
          columns: [%OdgnEcs.Column{name: "n", type: :int}]
        })

      {:ok, eid} = OdgnEcs.create(world)
      :ok = OdgnEcs.put(world, eid, "counter", %{"n" => 0})

      chime = %OdgnEcs.System{
        name: "chime",
        every: 100,
        run: fn _, _step ->
          Agent.update(counts, fn c -> %{c | system: c.system + 1} end)
        end
      }

      engine =
        OdgnEcsEngine.new(world,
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
          :ok = OdgnEcs.put(step.world, eid, "counter", %{"n" => 7})
        end)

      assert Agent.get(counts, &Map.take(&1, [:commit, :busy, :input, :output, :system])) ==
               %{commit: 2, busy: 1, input: 1, output: 1, system: 0}

      assert OdgnEcs.get(world, eid, "counter") == %{"n" => 7}

      # Also verify System step commits once with a real retry
      Agent.update(counts, fn c -> %{c | commit: 0, busy: 0, output: 0, lock: true} end)
      _engine = OdgnEcsEngine.advance(engine, 100)

      assert Agent.get(counts, &Map.take(&1, [:commit, :busy, :input, :output, :system])) ==
               %{commit: 2, busy: 1, input: 1, output: 1, system: 1}

      :ok = Exqlite.Sqlite3.close(blocker)
      :ok = OdgnEcs.close(world)
    end

    @tag :tmp_dir
    test "unrecoverable commit failure stops the engine and a fresh engine recovers from committed state",
         %{tmp_dir: dir} do
      path = Path.join(dir, "world.db")
      {:ok, state} = Agent.start_link(fn -> %{fail: false, commit: 0, input: 0, output: 0} end)
      test = self()

      on_commit = fn do_commit ->
        fail =
          Agent.get_and_update(state, fn s -> {s.fail, %{s | commit: s.commit + 1}} end)

        if fail, do: {:error, :storage_unavailable}, else: do_commit.()
      end

      {:ok, world} =
        OdgnEcs.open(path, backend: OdgnEcs.PortableBackend, on_commit: on_commit)

      {:ok, world} =
        OdgnEcs.define(world, %OdgnEcs.Component{
          name: "counter",
          columns: [%OdgnEcs.Column{name: "n", type: :int}]
        })

      {:ok, eid} = OdgnEcs.create(world)
      :ok = OdgnEcs.put(world, eid, "counter", %{"n" => 1})

      engine =
        OdgnEcsEngine.new(world,
          output: fn ->
            Agent.update(state, fn s -> %{s | output: s.output + 1} end)
            :out
          end,
          on_step: &send(test, {:on_step, &1})
        )

      Agent.update(state, fn s -> %{s | fail: true} end)

      reason =
        catch_exit(
          OdgnEcsEngine.step(engine, fn step ->
            Agent.update(state, fn s -> %{s | input: s.input + 1} end)
            :ok = OdgnEcs.put(step.world, eid, "counter", %{"n" => 99})
          end)
        )

      assert {:commit_failed, :storage_unavailable} = reason
      assert OdgnEcsEngine.stopped?(engine)
      assert Agent.get(state, & &1) == %{fail: true, commit: 1, input: 1, output: 1}
      refute_received {:on_step, _}

      assert {:engine_stopped, _} = catch_exit(OdgnEcsEngine.step(engine, fn _ -> :ok end))
      assert {:engine_stopped, _} = catch_exit(OdgnEcsEngine.advance(engine, 100))

      # Recovery: close and reopen the World from committed state
      :ok = OdgnEcs.close(world)
      {:ok, recovered} = OdgnEcs.open(path)
      assert OdgnEcs.get(recovered, eid, "counter") == %{"n" => 1}
      fresh = OdgnEcsEngine.new(recovered)

      {{:ok, _}, _fresh} =
        OdgnEcsEngine.step(fresh, fn step ->
          :ok = OdgnEcs.put(step.world, eid, "counter", %{"n" => 2})
        end)

      assert OdgnEcs.get(recovered, eid, "counter") == %{"n" => 2}
      :ok = OdgnEcs.close(recovered)
    end
  end

  describe "World time and timer bounds on SQLite (S8)" do
    test "refuses invalid World times and timer instants before creating engine tables" do
      {:ok, world} = OdgnEcs.open(":memory:")
      {:ok, owner} = OdgnEcs.create(world)
      max_wt = Tables.max_world_time()
      max_at = Tables.max_timer_at()
      min_at = Tables.min_timer_at()

      for bad <- [-1, 1.5, 2.0, max_wt + 1, 9_007_199_254_740_991, "10", nil] do
        assert_raise ArgumentError, fn -> Tables.put_world_time(world, bad) end

        assert_raise ArgumentError, fn ->
          world.backend.engine_put_world_time(world.state, bad)
        end

        assert_raise ArgumentError, fn -> OdgnEcsEngine.new(world, world_time: bad) end
      end

      assert_raise ArgumentError, fn ->
        Timers.schedule(world, %{
          owner: owner,
          script: "host",
          name: "late",
          at: max_at + 1,
          message: "ring"
        })
      end

      assert_raise ArgumentError, fn ->
        Timers.schedule(world, %{
          owner: owner,
          script: "host",
          name: "early",
          at: min_at - 1,
          message: "ring"
        })
      end

      assert OdgnEcs.SQL.all!(
               OdgnEcsSqlite.conn!(world),
               "SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'ecs_engine_%'"
             ) == []

      engine = OdgnEcsEngine.new(world)
      _engine = OdgnEcsEngine.advance(engine, 500)

      :ok = OdgnEcs.begin(world)
      :ok = Tables.put_world_time(world, 900)
      assert_raise ArgumentError, fn -> Tables.put_world_time(world, 1.5) end
      assert Tables.world_time(world) == 900
      :ok = OdgnEcs.rollback(world)
      assert Tables.world_time(world) == 500

      :ok = OdgnEcs.close(world)
    end

    @tag :tmp_dir
    test "refuses an existing SQLite file that holds a fractional or invalid World time", %{
      tmp_dir: dir
    } do
      max_wt = Tables.max_world_time()

      for raw <- ["1.5", "NaN", "-1", Integer.to_string(max_wt + 1)] do
        path = Path.join(dir, "bad-#{String.replace(raw, ~r/[^a-zA-Z0-9]/, "_")}.db")
        {:ok, w1} = OdgnEcs.open(path)
        _ = OdgnEcsEngine.new(w1)

        OdgnEcs.SQL.run!(
          OdgnEcsSqlite.conn!(w1),
          "INSERT INTO ecs_engine_meta (key, value) VALUES ('world_time', ?1) " <>
            "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
          [raw]
        )

        :ok = OdgnEcs.close(w1)

        {:ok, w2} = OdgnEcs.open(path)
        assert_raise ArgumentError, fn -> Tables.world_time(w2) end
        assert_raise ArgumentError, fn -> OdgnEcsEngine.new(w2) end
        assert_raise ArgumentError, fn -> OdgnEcs.Inspect.clocks(w2) end
        :ok = OdgnEcs.close(w2)
      end
    end
  end

  defp collect(acc \\ []) do
    receive do
      {:ran, name, at} -> collect([{name, at} | acc])
    after
      0 -> Enum.reverse(acc)
    end
  end
end
