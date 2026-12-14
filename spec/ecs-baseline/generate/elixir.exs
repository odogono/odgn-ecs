# The baseline scenario on the Elixir libraries, as generate/scenario.ts runs
# it on the TypeScript ones (README.md lists the steps). It writes, into an
# output directory:
#
#   elixir-played.db    main.edl built, played and closed
#   elixir-migrated.db  a copy of it, reopened and migrated to main-v2.edl
#   elixir-log.json     what the World file alone doesn't show
#
# Run it from odgn_ecs_engine, which depends on the other three libraries:
#
#   cd packages/odgn_ecs_engine && mix run ../../spec/ecs-baseline/generate/elixir.exs <outdir>
alias OdgnEcs.{Column, Component}
alias OdgnEcsEngine.Delivery

defmodule Baseline do
  @inputs Path.expand("../inputs", __DIR__)

  def input(name), do: File.read!(Path.join(@inputs, name))
  def edl_path, do: Path.join(@inputs, "main.edl")

  # components.json in the spec's column format; a column is optional unless
  # it says otherwise, as in odgn_ecs
  def components do
    for c <- Jason.decode!(input("components.json")) do
      %Component{
        name: c["name"],
        play_state: c["play_state"] == true,
        columns:
          for col <- c["columns"] do
            %Column{
              name: col["name"],
              type: String.to_existing_atom(col["type"]),
              optional: col["optional"] != false,
              default: col["default"],
              index: col["index"] == true,
              on_delete: String.to_existing_atom(col["on_delete"] || "restrict")
            }
          end
      }
    end
  end

  def open(path) do
    {:ok, world} = OdgnEcs.open(path)

    Enum.reduce(OdgnEcsTalk.components() ++ OdgnEdl.components() ++ components(), world, fn c,
                                                                                            w ->
      {:ok, w} = OdgnEcs.define(w, c)
      w
    end)
  end

  def named(world, name), do: OdgnEdl.entity_named(world, name) || raise("No entity #{name}")

  # Takes 1 hp from each entity with stats, as scenario.ts's does
  def decay do
    %OdgnEcs.System{
      name: "decay",
      every: 1000,
      query: [with: ["stats"]],
      run: fn eids, step ->
        for eid <- eids do
          stats = OdgnEcs.get(step.world, eid, "stats")
          :ok = OdgnEcs.put(step.world, eid, "stats", %{stats | "hp" => stats["hp"] - 1})
        end
      end
    }
  end

  def played(path) do
    world = open(path)
    {:ok, world} = OdgnEdl.build(world, input("main.edl"), path: edl_path())
    id = &named(world, &1)

    # Edits made during play, outside any Step: the gate is opened, Pat, an Entity,
    # arrives holding the sign, the guard is hurt, and the sign is destroyed,
    # which empties Pat's hands (`nullify`)
    :ok = OdgnEcs.put(world, id.("gate"), "door", %{"is_open" => true})
    {:ok, pat} = OdgnEcs.create(world)
    :ok = OdgnEcs.put(world, pat, "described", %{"name" => "Pat"})
    :ok = OdgnEcs.put(world, pat, "location", %{"in" => id.("hall")})
    :ok = OdgnEcs.put(world, pat, "holder", %{"item" => id.("sign")})
    :ok = OdgnEcs.put(world, id.("guard"), "stats", %{"hp" => 17, "speed" => 2.25})
    :ok = OdgnEcs.delete(world, id.("sign"))

    {:ok, talk} = OdgnEcsTalk.start(world, capabilities: [&OdgnEcsEngine.Timers.capability/1])
    :ok = OdgnEcsTalk.load_atom_script(talk, "bell", input("bell.talk"))
    :ok = OdgnEcs.System.arm(world, [decay()], 0)

    Process.put(:steps, [])

    engine =
      OdgnEcsEngine.new(world, talk,
        world_time: 0,
        systems: [decay()],
        on_step: fn result -> Process.put(:steps, Process.get(:steps) ++ [result]) end
      )

    # a durable timer with arguments, due at 6500 ms
    {{:ok, _}, engine} =
      OdgnEcsEngine.step(
        engine,
        [%Delivery{to: id.("tower"), message: "arm", args: [5, "loud"]}],
        at: 1500
      )

    # the System falls due at 1000 and runs once, at 2500
    engine = OdgnEcsEngine.advance(engine, 2500)

    # a Request whose Run waits 2 s, left waiting when the World closes
    {{:ok, _}, _engine} =
      OdgnEcsEngine.step(
        engine,
        fn step ->
          OdgnEcsEngine.ask(
            step,
            %Delivery{to: id.("tower"), message: "slow", asks: :request},
            %{actor: id.("tower"), input: "slow"},
            fn _step, _outcome -> nil end
          )
        end,
        at: 3000
      )

    names =
      for name <- ~w(gate guard hall key old_bench shadow sign tower yard), into: %{} do
        {name, Map.get(OdgnEdl.definition_names(world), name) || deleted_eid(world, name)}
      end

    NorthTalk.close(talk.owner)
    :ok = OdgnEcs.close(world)

    %{names: names, pat: pat, steps: Enum.map(Process.get(:steps), &step_summary/1)}
  end

  def migrated(path) do
    world = open(path)
    {:ok, world, plan} = OdgnEdl.migrate(world, input("main-v2.edl"), path: edl_path())
    :ok = OdgnEcs.close(world)
    Map.from_struct(plan)
  end

  # Atom keys order by when the VM made each atom, which can differ from one
  # run to the next; string keys order by their text
  def string_keys(%{} = map) when not is_struct(map),
    do: Map.new(map, fn {k, v} -> {to_string(k), string_keys(v)} end)

  def string_keys(list) when is_list(list), do: Enum.map(list, &string_keys/1)
  def string_keys(other), do: other

  defp deleted_eid(world, name) do
    [[eid]] =
      OdgnEcs.SQL.all!(world.conn, "SELECT eid FROM edl_deleted_name WHERE name = ?1", [name])

    eid
  end

  defp step_summary({:ok, out}),
    do: %{
      ok: true,
      world_time: out.world_time,
      changes: Enum.map(out.changes, &Tuple.to_list/1)
    }

  defp step_summary({:error, reason}), do: %{ok: false, error: inspect(reason)}
  defp step_summary(other), do: %{other: inspect(other)}
end

[out] = System.argv()
out = Path.expand(out)
File.mkdir_p!(out)

fresh = fn name ->
  path = Path.join(out, name)
  Enum.each(["", "-wal", "-shm", "-journal"], &File.rm(path <> &1))
  path
end

played = fresh.("elixir-played.db")
log = Baseline.played(played)
migrated = fresh.("elixir-migrated.db")
File.cp!(played, migrated)
plan = Baseline.migrated(migrated)

for db <- [played, migrated] do
  wal = db <> "-wal"

  if File.exists?(wal) and File.stat!(wal).size > 0,
    do: raise("#{wal} still holds pages after closing")

  Enum.each(["-wal", "-shm"], &File.rm(db <> &1))
end

File.write!(
  Path.join(out, "elixir-log.json"),
  Jason.encode!(Baseline.string_keys(Map.put(log, :migration, plan)), pretty: true) <> "\n"
)

IO.puts("wrote the Elixir baseline Worlds into #{out}")
