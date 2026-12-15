# The interchange stages on the Elixir libraries, as stages.ts runs them on
# the TypeScript ones, step for step (README.md lists them). It runs one
# stage on a World file and writes its report as JSON:
#
#   cd impl/elixir/odgn_ecs_talk &&
#     mix run ../../../tools/interchange/elixir.exs <stage> <world.db> <report.json>
#
# odgn_ecs_talk depends on odgn_ecs, so both libraries are
# loaded. The inputs are the extraction baseline's.
# ODGN_INTERCHANGE_OPTIONAL_REFERENCES=1 opens a World the pre-extraction
# TypeScript wrote (stages.ts's `optionalReferences`).
alias OdgnEcs.{Column, Component, SQL}
alias OdgnEcsEngine.{Delivery, Tables, Timers}

defmodule Interchange do
  @inputs Path.expand("../../spec/ecs-baseline/inputs", __DIR__)

  # what stages.ts's EDL says its path is, so includes resolve alike
  def input(name), do: File.read!(Path.join(@inputs, name))
  def edl_path, do: Path.join(@inputs, "main.edl")

  # components.json in the corpus's column format; a column is optional
  # unless it says otherwise
  def components do
    for c <- JSON.decode!(input("components.json")) do
      %Component{
        name: c["name"],
        play_state: c["play_state"] == true,
        columns:
          for col <- c["columns"] do
            %Column{
              name: col["name"],
              type: String.to_existing_atom(col["type"]),
              optional:
                col["optional"] != false or
                  (col["type"] == "eid" and optional_references?()),
              default: col["default"],
              index: col["index"] == true,
              on_delete: String.to_existing_atom(col["on_delete"] || "restrict")
            }
          end
      }
    end
  end

  # Declares every Reference optional, as the pre-extraction TypeScript did,
  # to open a World it wrote: both libraries refuse to make a stored column
  # required
  def optional_references?, do: System.get_env("ODGN_INTERCHANGE_OPTIONAL_REFERENCES") == "1"

  def open(path) do
    {:ok, world} = OdgnEcs.open(path)
    all = OdgnEcsTalk.components() ++ OdgnEdl.components() ++ components()
    Enum.reduce(all, world, fn c, w -> elem(OdgnEcs.define(w, c), 1) end)
  end

  def named(world, name), do: OdgnEdl.entity_named(world, name) || raise("No entity #{name}")

  # Takes 1 hp from each entity with stats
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

  # The Host's own table, as stages.ts describes it
  @host_table "CREATE TABLE IF NOT EXISTS host_outbox (id INTEGER PRIMARY KEY, actor INTEGER, text TEXT NOT NULL)"

  # The adapter and engine as the Host starts them, from the stored World
  # time unless one is given
  def start(world, opts \\ []) do
    :ok = Tables.ensure(world)
    SQL.exec!(OdgnEcs.SQLite.conn!(world), @host_table)

    {:ok, talk} =
      OdgnEcsTalk.start(world,
        capabilities: [&OdgnEcsTalk.Timers.capability/1],
        on_show: fn eid, text ->
          SQL.run!(OdgnEcs.SQLite.conn!(world), "INSERT INTO host_outbox (actor, text) VALUES (?1, ?2)", [
            eid,
            text
          ])
        end
      )

    # NorthTalk 0.15.0 (ADR 0185) spells `clock.now` with `for`; keep the baseline file untouched.
    bell = String.replace(input("bell.talk"), "ask clock to now", "ask clock for now")
    :ok = OdgnEcsTalk.load_atom_script(talk, "bell", bell)
    Process.put(:steps, [])

    engine =
      OdgnEcsEngine.new(
        world,
        talk,
        [
          systems: [decay()],
          on_step: fn result -> Process.put(:steps, Process.get(:steps) ++ [result]) end
        ] ++ opts
      )

    {engine, talk}
  end

  def steps, do: Enum.map(Process.get(:steps), &step_summary/1)

  defp step_summary({:ok, out}),
    do: %{
      "ok" => true,
      "world_time" => out.world_time,
      "changes" => Enum.map(out.changes, &Tuple.to_list/1)
    }

  defp step_summary({:error, reason}), do: %{"ok" => false, "error" => inspect(reason)}

  def close(world, talk) do
    if talk, do: NorthTalk.close(talk.owner)
    :ok = OdgnEcs.close(world)
  end

  # What a reopened World shows before anything is done to it
  def on_open(world) do
    %{
      "changes" => Enum.map(OdgnEcs.take_changes(world), &Tuple.to_list/1),
      "waiting" =>
        for(w <- Tables.take_waiting(world), do: %{"actor" => w.actor, "input" => w.input}),
      "world_time" => Tables.world_time(world)
    }
  end

  def timers(world) do
    for t <- Timers.all(world), t["script"] == "bell" do
      Map.take(t, ~w(args at message name owner))
    end
  end

  def names(world), do: OdgnEdl.definition_names(world)

  # -- The stages ---------------------------------------------------------------

  def stage("write", path) do
    world = open(path)
    {:ok, world} = OdgnEdl.build(world, input("main.edl"), path: edl_path())
    id = &named(world, &1)
    # the Definition names as built, before play deletes the sign
    names = names(world)

    :ok = OdgnEcs.put(world, id.("gate"), "door", %{"is_open" => true})
    {:ok, pat} = OdgnEcs.create(world)
    :ok = OdgnEcs.put(world, pat, "described", %{"name" => "Pat"})
    :ok = OdgnEcs.put(world, pat, "location", %{"in" => id.("hall")})
    :ok = OdgnEcs.put(world, pat, "holder", %{"item" => id.("sign")})
    :ok = OdgnEcs.put(world, id.("guard"), "stats", %{"hp" => 17, "speed" => 2.25})
    :ok = OdgnEcs.delete(world, id.("sign"))

    :ok = OdgnEcs.System.arm(world, [decay()], 0)
    {engine, talk} = start(world, world_time: 0)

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

    close(world, talk)
    %{"names" => names, "pat" => pat, "steps" => steps()}
  end

  def stage("migrate", path) do
    world = open(path)
    {:ok, world, plan} = OdgnEdl.migrate(world, input("main-v2.edl"), path: edl_path())
    close(world, nil)
    string_keys(Map.from_struct(plan))
  end

  def stage("play", path) do
    world = open(path)
    opened = on_open(world)
    id = &named(world, &1)

    # a default fills the property a write leaves out
    :ok = OdgnEcs.put(world, id.("key"), "stats", %{"hp" => 4})
    key_stats = OdgnEcs.get(world, id.("key"), "stats")
    # a Reference to an entity the new text added
    :ok = OdgnEcs.put(world, id.("garden"), "holder", %{"item" => id.("key")})
    # an entity made in this language, after the ones the other made
    {:ok, quinn} = OdgnEcs.create(world)
    :ok = OdgnEcs.put(world, quinn, "described", %{"name" => "Quinn"})
    :ok = OdgnEcs.put(world, quinn, "location", %{"in" => id.("garden")})
    # deleting the guard takes the shadow tethered to it (`cascade`)
    guard = id.("guard")
    shadow = id.("shadow")
    :ok = OdgnEcs.delete(world, guard)

    # transactional Host collections survive reopen and cross-language interchange
    :ok = OdgnEcs.define_collection(world, "host_notes", :string)
    :ok = OdgnEcs.host_put(world, "host_notes", "b", nil)
    :ok = OdgnEcs.host_put(world, "host_notes", "a", %{"tag" => "first"})
    :ok = OdgnEcs.host_put(world, "host_notes", "\uE000", "pua")
    :ok = OdgnEcs.host_put(world, "host_notes", "😀", "emoji")
    :ok = OdgnEcs.define_collection(world, "host_seq", :int)
    :ok = OdgnEcs.host_put(world, "host_seq", 10, "ten")
    :ok = OdgnEcs.host_put(world, "host_seq", -2, "neg")
    :ok = OdgnEcs.host_put(world, "host_seq", 2, "two")

    # at 6500 the timer fires with its arguments, and the System catches up
    {engine, talk} = start(world)
    engine = OdgnEcsEngine.advance(engine, 6500)
    # a keyed Step whose receipt survives reopen and deduplicates across languages
    {{:ok, _}, _engine} =
      OdgnEcsEngine.step(engine, fn _ -> "committed" end,
        idempotency_key: "interchange-step-1",
        receipt_result: %{"ok" => true, "stage" => "play"}
      )

    report = %{
      "after" => %{
        "guard" => OdgnEcs.exists?(world, guard),
        "key_stats" => key_stats,
        "quinn" => quinn,
        "shadow" => OdgnEcs.exists?(world, shadow),
        "timers" => timers(world)
      },
      "opened" => opened,
      "steps" => steps()
    }

    close(world, talk)
    report
  end

  def stage("read", path) do
    world = open(path)
    opened = on_open(world)

    entities =
      for eid <- OdgnEcs.entities(world),
          into: %{},
          do: {Integer.to_string(eid), OdgnEcs.components(world, eid)}

    names = names(world)
    {engine, talk} = start(world)
    # retrying the keyed Step from `play` deduplicates without re-running or emitting on_step
    {{:ok, retried}, engine} =
      OdgnEcsEngine.step(
        engine,
        fn _ -> raise "interchange retry must not execute" end,
        idempotency_key: "interchange-step-1"
      )

    # the System was last run at 6500, so it is next due at 7500
    _engine = OdgnEcsEngine.advance(engine, 7500)

    {:ok, host_notes} = OdgnEcs.host_scan(world, "host_notes")
    {:ok, host_seq} = OdgnEcs.host_scan(world, "host_seq")
    {:ok, null_value} = OdgnEcs.host_get(world, "host_notes", "b")

    receipts =
      for r <- OdgnEcsEngine.list_receipts(world) do
        base = %{"key" => r.key, "world_time" => r.world_time, "has_result" => r.has_result}
        if r.has_result, do: Map.put(base, "result", r.result), else: base
      end

    report = %{
      "entities" => entities,
      "host" => %{
        "collections" =>
          Map.new(OdgnEcs.host_collections(world), fn {k, v} -> {k, Atom.to_string(v)} end),
        "missing" => OdgnEcs.host_get(world, "host_notes", "missing") == :not_found,
        "notes" => Enum.map(host_notes, fn {k, v} -> [k, v] end),
        "null_value" => null_value,
        "seq" => Enum.map(host_seq, fn {k, v} -> [k, v] end)
      },
      "names" => names,
      "opened" => opened,
      "receipts" => %{
        "deduplicated" => retried.deduplicated == true,
        "list" => receipts
      },
      "steps" => steps(),
      "timers" => timers(world)
    }

    close(world, talk)
    report
  end

  # Atom keys order by when the VM made each atom; string keys by their text
  def string_keys(%{} = map) when not is_struct(map),
    do: Map.new(map, fn {k, v} -> {to_string(k), string_keys(v)} end)

  def string_keys(list) when is_list(list), do: Enum.map(list, &string_keys/1)
  def string_keys(other), do: other
end

case System.argv() do
  [stage, path, out] when stage in ~w(write migrate play read) ->
    report = Interchange.stage(stage, Path.expand(path))
    File.write!(out, JSON.encode!(report) <> "\n")

  _ ->
    IO.puts(:stderr, "usage: elixir.exs <write|migrate|play|read> <world.db> <report.json>")
    System.halt(2)
end
