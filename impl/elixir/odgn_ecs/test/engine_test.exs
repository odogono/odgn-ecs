defmodule OdgnEcsEngine.HostTest do
  use ExUnit.Case, async: true
  alias OdgnEcsEngine.{Tables, Timers}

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
        OdgnEcsEngine.new(world, nil,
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

  defp collect(acc \\ []) do
    receive do
      {:ran, name, at} -> collect([{name, at} | acc])
    after
      0 -> Enum.reverse(acc)
    end
  end
end
