defmodule OdgnEcsTalk.RunBudgetTest do
  use ExUnit.Case, async: true

  alias OdgnEcs.{Column, Component}
  alias OdgnEcsTalk.RunBudgetError

  @t0 ~U[2025-01-01 00:00:00.000000Z]

  defp stats_component do
    %Component{
      name: "stats",
      columns: [%Column{name: "gold", type: :int, default: 0}]
    }
  end

  defp open_world do
    {:ok, world} = OdgnEcs.open()

    Enum.reduce(OdgnEcsTalk.components() ++ [stats_component()], world, fn comp, w ->
      {:ok, w} = OdgnEcs.define(w, comp)
      w
    end)
  end

  test "with_budget shares one fuel and host_sends budget across multiple deliveries and rejects invalid limits" do
    world = open_world()
    {:ok, talk} = OdgnEcsTalk.start(world, world_access: :none)

    :ok =
      OdgnEcsTalk.load_script(
        talk,
        "worker",
        """
        on work
          put 0 into i
          repeat 10 times
            put i + 1 into i
          end repeat
        end work
        """
      )

    assert_raise ArgumentError, fn -> OdgnEcsTalk.with_budget(talk, [fuel: 0], fn -> :ok end) end
    assert_raise ArgumentError, fn -> OdgnEcsTalk.with_budget(talk, [fuel: -5], fn -> :ok end) end

    assert_raise ArgumentError, fn ->
      OdgnEcsTalk.with_budget(talk, [host_sends: -1], fn -> :ok end)
    end

    :ok = OdgnEcs.begin(world)

    result =
      OdgnEcsTalk.with_budget(talk, [fuel: 5_000, host_sends: 2], fn ->
        {:ok, _} = OdgnEcsTalk.deliver_script(talk, "worker", "work")
        {:ok, _} = OdgnEcsTalk.pump_until_idle(talk, @t0)
        {:ok, _} = OdgnEcsTalk.deliver_script(talk, "worker", "work")
        {:ok, _} = OdgnEcsTalk.pump_until_idle(talk, @t0)
        OdgnEcsTalk.deliver_script(talk, "worker", "work")
      end)

    :ok = OdgnEcs.rollback(world)

    assert {:error, %RunBudgetError{} = err} = result
    assert err.reason == :budget_host_sends_exhausted
    assert err.recent_sends == ["script:worker:work", "script:worker:work"]
    assert err.scripts_ran == ["worker"]
    assert err.fuel_used > 0
    assert OdgnEcsTalk.stopped?(talk)

    OdgnEcsTalk.close(talk)
    OdgnEcs.close(world)
  end

  test "preempted Segment inside an outer Store transaction unwinds with zero effect failure reports" do
    world = open_world()
    {:ok, hero} = OdgnEcs.create(world)
    :ok = OdgnEcs.put(world, hero, "stats", %{"gold" => 10})

    {:ok, reports} = Agent.start_link(fn -> [] end)

    {:ok, talk} =
      OdgnEcsTalk.start(world,
        on_report: fn report -> Agent.update(reports, &(&1 ++ [report])) end
      )

    :ok =
      OdgnEcsTalk.load_script(
        talk,
        "mutator",
        """
        on spendAndLoop who
          ask world to change who, "stats", {gold: 999}
          repeat forever
          end repeat
        end spendAndLoop
        """
      )

    :ok = OdgnEcs.begin(world)

    result =
      OdgnEcsTalk.deliver_batch(
        talk,
        [%{script: "mutator", message: "spendAndLoop", args: [OdgnEcsTalk.handle(talk, hero)]}],
        @t0,
        budget: [fuel: 80, host_sends: 2]
      )

    :ok = OdgnEcs.rollback(world)

    assert {:error, %RunBudgetError{} = err} = result
    assert err.reason == :budget_fuel_exhausted
    assert err.fuel_used <= 120
    assert err.recent_sends == ["script:mutator:spendAndLoop"]
    assert OdgnEcs.get(world, hero, "stats") == %{"gold" => 10}
    refute Enum.any?(Agent.get(reports, & &1), &(&1["kind"] == "effect failure"))
    assert OdgnEcsTalk.stopped?(talk)

    assert {:error, {:stopped, :budget_fuel_exhausted}} =
             OdgnEcsTalk.deliver(talk, hero, "spendAndLoop", [1])

    assert {:error, {:stopped, :budget_fuel_exhausted}} = OdgnEcsTalk.save(talk)

    OdgnEcsTalk.close(talk)
    OdgnEcs.close(world)
  end
end
