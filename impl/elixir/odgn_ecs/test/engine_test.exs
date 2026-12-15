defmodule OdgnEcsEngine.HostTest do
  use ExUnit.Case, async: true
  alias OdgnEcsEngine.{Delivery, Tables, Timers}

  defmodule FakeAdapter do
    @behaviour OdgnEcsEngine.Adapter
    defstruct [:world, :state]

    def new(world) do
      {:ok, agent} = Agent.start_link(fn -> :waiting end)
      %__MODULE__{world: world, state: agent}
    end

    def reply(%__MODULE__{state: agent}, value) do
      Agent.update(agent, fn _ -> {:replied, value} end)
    end

    @impl true
    def deliver(_talk, _eid, _msg, _args, _opts), do: {:ok, "d-1"}

    @impl true
    def request(%__MODULE__{state: agent}, _eid, _msg, _args, _now, _opts), do: {:ok, agent}

    @impl true
    def request_service(%__MODULE__{state: agent}, _svc, _msg, _args, _now, _opts),
      do: {:ok, agent}

    @impl true
    def decide(%__MODULE__{state: agent}, _eid, _msg, _args, _opts), do: {:ok, agent}

    @impl true
    def decide_service(%__MODULE__{state: agent}, _svc, _msg, _args, _opts), do: {:ok, agent}

    @impl true
    def pump_until_idle(_talk, _now, _opts), do: {:ok, nil}

    @impl true
    def outcome(agent), do: Agent.get(agent, & &1)

    @impl true
    def abandon(_agent), do: :ok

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
    end
  end

  describe "engine commit retries and stop semantics (ADR 0006)" do
    test "backend storage retry succeeds without repeating application code or output callback" do
      {:ok, counts} =
        Agent.start_link(fn -> %{commit: 0, input: 0, output: 0, system: 0} end)

      on_commit = fn do_commit ->
        attempt =
          Agent.get_and_update(counts, fn c -> {c.commit + 1, %{c | commit: c.commit + 1}} end)

        if attempt == 1 do
          # Simulate backend-owned retry on transient storage failure
          Agent.update(counts, fn c -> %{c | commit: c.commit + 1} end)
          do_commit.()
        else
          do_commit.()
        end
      end

      {:ok, world} =
        OdgnEcs.open(":memory:", backend: OdgnEcs.PortableBackend, on_commit: on_commit)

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

      {{:ok, _}, engine} =
        OdgnEcsEngine.step(engine, fn step ->
          Agent.update(counts, fn c -> %{c | input: c.input + 1} end)
          :ok = OdgnEcs.put(step.world, eid, "counter", %{"n" => 7})
        end)

      assert Agent.get(counts, & &1) == %{commit: 2, input: 1, output: 1, system: 0}
      assert OdgnEcs.get(world, eid, "counter") == %{"n" => 7}

      # Also verify System step commits once with retry
      Agent.update(counts, fn c -> %{c | commit: 0, output: 0} end)
      _engine = OdgnEcsEngine.advance(engine, 100)
      assert Agent.get(counts, & &1) == %{commit: 2, input: 1, output: 1, system: 1}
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

  defp collect(acc \\ []) do
    receive do
      {:ran, name, at} -> collect([{name, at} | acc])
    after
      0 -> Enum.reverse(acc)
    end
  end
end
