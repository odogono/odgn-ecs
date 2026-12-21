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

  defp open_backend(:memory), do: OdgnEcs.open()

  defp open_backend(:portable) do
    OdgnEcs.open(backend: OdgnEcs.PortableBackend)
  end

  test "a Script timer survives a Step without an adapter" do
    {:ok, world} = OdgnEcs.open()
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

      {:ok, world} = OdgnEcs.open()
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

  for kind <- [:memory, :portable] do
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
        OdgnEcs.open(backend: OdgnEcs.PortableBackend, on_put_world_time: on_put)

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
        OdgnEcs.open(backend: OdgnEcs.PortableBackend, on_commit: on_commit)

      engine = OdgnEcsEngine.new(world)
      stale = engine

      assert :timeout ==
               catch_exit(OdgnEcsEngine.step(engine, fn _ -> :ok end, at: 42))

      assert OdgnEcsEngine.stopped?(engine)
      assert OdgnEcsEngine.stopped?(stale)

      assert {:engine_stopped, {:exit, :timeout}} ==
               catch_exit(OdgnEcsEngine.step(stale, fn _ -> :ok end))
    end
  end

  describe "World time and timer bounds (S8)" do
    for kind <- [:memory, :portable, :mnesia] do
      test "refuses invalid World times and timer instants before writing (#{kind})" do
        {:ok, world} =
          case unquote(kind) do
            :memory -> OdgnEcs.open()
            :portable -> OdgnEcs.open(backend: OdgnEcs.PortableBackend)
            :mnesia -> OdgnEcs.open(backend: OdgnEcs.Mnesia)
          end

        {:ok, owner} = OdgnEcs.create(world)
        max_wt = Tables.max_world_time()
        max_at = Tables.max_timer_at()
        min_at = Tables.min_timer_at()

        invalid_times = [-1, 1.5, 2.0, max_wt + 1, 9_007_199_254_740_991, "10", nil, :bad]

        for bad <- invalid_times do
          assert_raise ArgumentError, fn -> Tables.put_world_time(world, bad) end

          assert_raise ArgumentError, fn ->
            world.backend.engine_put_world_time(world.state, bad)
          end

          assert_raise ArgumentError, fn -> OdgnEcsEngine.new(world, world_time: bad) end
        end

        assert Tables.world_time(world) == 0

        engine = OdgnEcsEngine.new(world)
        engine = OdgnEcsEngine.advance(engine, 500)

        for bad <- invalid_times do
          if bad != nil do
            assert_raise ArgumentError, fn ->
              OdgnEcsEngine.step(engine, fn _ -> :nope end, at: bad)
            end
          end

          assert_raise ArgumentError, fn -> OdgnEcsEngine.advance(engine, bad) end
          assert OdgnEcsEngine.world_time(engine) == 500
          assert Tables.world_time(world) == 500
        end

        invalid_ats = [
          max_at + 1,
          9_007_199_254_740_991,
          9_007_199_254_740_992,
          min_at - 1,
          1.5,
          2.0,
          "100",
          nil
        ]

        for bad_at <- invalid_ats do
          assert_raise ArgumentError, fn ->
            Timers.schedule(world, %{
              owner: owner,
              script: "host",
              name: "bad",
              at: bad_at,
              message: "ring"
            })
          end

          assert_raise ArgumentError, fn ->
            world.backend.engine_schedule_timer(world.state, %{
              owner: owner,
              script: "host",
              name: "bad",
              at: bad_at,
              message: "ring",
              args: "[]"
            })
          end
        end

        assert Timers.all(world) == []

        # Inside an open transaction, a refused write leaves earlier work intact and rollback restores prior state
        :ok = OdgnEcs.begin(world)
        :ok = Tables.put_world_time(world, 900)
        assert_raise ArgumentError, fn -> Tables.put_world_time(world, 1.5) end
        assert Tables.world_time(world) == 900
        :ok = OdgnEcs.rollback(world)
        assert Tables.world_time(world) == 500

        :ok = OdgnEcs.close(world)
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
