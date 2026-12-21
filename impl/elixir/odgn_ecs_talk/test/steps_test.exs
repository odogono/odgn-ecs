# Runs the shared Step cases in corpus/steps (ADR 0003), which the
# TypeScript engine runs too. The format is in corpus/README.md.
defmodule OdgnEcsEngine.StepsTest do
  use ExUnit.Case, async: true

  alias NorthTalk.Capability
  alias OdgnEcs.{Column, Component, Recording}
  alias OdgnEcsEngine.{Delivery, Tables, Timers}
  alias OdgnEcsTalk.Values

  @epoch ~U[2000-01-01 00:00:00Z]

  for {file, label, spec} <- OdgnEcsEngine.Corpus.suite!("steps"),
      backend <- [:sqlite, :memory, :portable, :mnesia] do
    @external_resource file

    describe "#{backend} #{label}" do
      for c <- spec["cases"] do
        test c["name"] do
          run_case(unquote(Macro.escape(spec)), unquote(Macro.escape(c)), unquote(backend))
        end

        if Enum.any?(c["steps"], &Map.has_key?(&1, "inspect")) do
          control =
            Map.update!(c, "steps", fn steps ->
              Enum.reject(steps, &Map.has_key?(&1, "inspect"))
            end)

          test c["name"] <> " (without inspection)" do
            run_case(
              unquote(Macro.escape(spec)),
              unquote(Macro.escape(control)),
              unquote(backend)
            )
          end
        end
      end
    end
  end

  # The case's Steps, each checked as it runs
  defp run_case(spec, c, backend) do
    case engine(spec, c, backend) do
      :init_error_checked ->
        :ok

      {engine, ctx} ->
        if c["fail_first_output"], do: Process.put(:fail_first_output, true)

        history =
          if c["execution_log"] do
            {:ok, history} = OdgnEcs.Inspect.start_recording(engine.world, systems: true)
            history
          end

        Enum.reduce(c["steps"], engine, &run_step(&1, &2, ctx))
        OdgnEcs.close(engine.world)

        if history do
          %{status: :detached, evicted: 0, records: records} =
            Recording.read(history, limit: length(c["execution_log"]) + 1)

          rows = Enum.map(records, &execution_row/1)
          assert rows |> JSON.encode!() |> JSON.decode!() == c["execution_log"]
        end
    end
  end

  defp execution_row(%{type: :system, transactional: true} = r),
    do: [r.sequence, :system, r.name, r.time_source, r.at, r.context, r.matched]

  defp execution_row(%{type: :outcome} = r),
    do: [
      r.sequence,
      :outcome,
      r.execution,
      if(r.outcome == :returned, do: :success, else: r.outcome)
    ]

  defp execution_row(%{type: :transaction} = r),
    do: [r.sequence, :transaction, r.execution, r.outcome, r.commit]

  defp execution_row(%{type: :change} = r), do: [r.sequence, :change, r.component, r.commit]

  defp run_step(%{"inspect" => expected}, engine, _ctx) do
    labels = labels(engine.world)

    if scripts = expected["scripts"] do
      {:ok, rows} = OdgnEcsTalk.inspect_scripts(engine.talk)

      assert Enum.map(rows, fn %{script: script, owner: owner} ->
               name = if owner.kind == :entity, do: labels[owner.id], else: owner.name
               [script, Atom.to_string(owner.kind), name]
             end) == scripts
    end

    if runs = expected["runs"] do
      {:ok, rows} = OdgnEcsTalk.inspect_active_runs(engine.talk)
      assert {:ok, ^rows} = OdgnEcsTalk.inspect_active_runs(engine.talk)

      assert Enum.map(rows, fn run ->
               [
                 run.id,
                 run.script,
                 run.status,
                 run.receiver && labels[run.receiver.id],
                 run.service
               ]
             end) == runs
    end

    engine
  end

  defp run_step(%{"step" => input} = s, engine, _ctx) do
    expect = s["expect"] || %{}

    if expect["argument_error"] do
      assert_raise ArgumentError, fn ->
        OdgnEcsEngine.step(engine, input(engine, input), step_opts(s))
      end

      assert take(:steps) == []

      if Map.has_key?(expect, "world_time"),
        do: assert(OdgnEcsEngine.world_time(engine) == expect["world_time"])

      if Map.has_key?(expect, "stored_world_time"),
        do: assert(Tables.world_time(engine.world) == expect["stored_world_time"])

      engine
    else
      {result, engine} = OdgnEcsEngine.step(engine, input(engine, input), step_opts(s))
      emitted = take(:steps)

      if match?({:ok, %{deduplicated: true}}, result) do
        assert emitted == []
      end

      check_step(engine, expect, result)
      check_deadline(engine, s)
      engine
    end
  end

  defp run_step(%{"schedule_timer" => t} = s, engine, _ctx) do
    expect = s["expect"] || %{}

    timer = %{
      owner: id(engine.world, t["owner"]),
      script: t["script"],
      name: t["name"],
      at: t["at"],
      message: t["message"]
    }

    if expect["argument_error"] do
      assert_raise ArgumentError, fn -> Timers.schedule(engine.world, timer) end
    else
      :ok = Timers.schedule(engine.world, timer)
    end

    check_deadline(engine, s)
    engine
  end

  defp run_step(%{"load_script" => entry} = s, engine, _ctx) do
    expect = s["expect"] || %{}
    result = OdgnEcsTalk.load_script(engine.talk, entry["script"], entry["source"])

    if expect["error"] do
      assert match?({:error, _}, result), "load_script should have failed: #{inspect(result)}"
    else
      assert result == :ok, "load_script failed: #{inspect(result)}"
    end

    engine
  end

  defp run_step(%{"batch" => raw_items} = s, engine, ctx) do
    expect = s["expect"] || %{}
    at = Map.get(s, "at", 0)
    now = DateTime.add(@epoch, at, :millisecond)

    between = fn ->
      pending =
        Agent.get_and_update(ctx.followups, fn items -> {Enum.reverse(items), []} end)

      for msg <- pending, do: {:ok, _} = OdgnEcsTalk.broadcast(engine.talk, msg)
      pending != []
    end

    batch_opts = [between: between]

    batch_opts =
      case s["budget"] do
        nil ->
          batch_opts

        raw when is_map(raw) ->
          budget =
            []
            |> maybe_put(:fuel, raw["fuel"])
            |> maybe_put(:host_sends, raw["host_sends"])

          Keyword.put(batch_opts, :budget, budget)
      end

    :ok = OdgnEcs.begin(engine.world)

    outcome =
      try do
        items = Enum.map(raw_items, &batch_item(engine, &1))

        case OdgnEcsTalk.deliver_batch(engine.talk, items, now, batch_opts) do
          {:ok, result} ->
            :ok = OdgnEcs.commit(engine.world)
            {:ok, result}

          {:error, error} ->
            :ok = OdgnEcs.rollback(engine.world)
            {:error, error}
        end
      rescue
        error ->
          :ok = OdgnEcs.rollback(engine.world)
          {:error, error}
      end

    case outcome do
      {:error, error} ->
        assert expect["error"] == true, "batch failed: #{inspect(error)}"

        if Map.has_key?(expect, "fault_reason") do
          assert %OdgnEcsTalk.RunBudgetError{reason: reason} = error
          assert Atom.to_string(reason) == expect["fault_reason"], "fault_reason"
        end

        if Map.has_key?(expect, "max_fuel_used") do
          assert %OdgnEcsTalk.RunBudgetError{fuel_used: used} = error
          assert used <= expect["max_fuel_used"], "fuel_used #{used} > #{expect["max_fuel_used"]}"
        end

      {:ok, result} ->
        refute expect["error"], "batch should have failed"

        if Map.has_key?(expect, "next_deadline") do
          actual =
            case result.next_deadline do
              nil -> nil
              dt -> ceil_world_ms(dt)
            end

          assert actual == expect["next_deadline"], "next_deadline"
        end
    end

    if Map.has_key?(expect, "stopped") do
      assert OdgnEcsTalk.stopped?(engine.talk) == expect["stopped"], "stopped"
    end

    if Map.has_key?(expect, "log") do
      assert ctx.take_log.() == expect["log"], "log"
    end

    if Map.has_key?(expect, "output") do
      labels = labels(engine.world)

      assert for([eid, text] <- ctx.take_shown.(), do: [labels[eid], text]) == expect["output"],
             "output"
    end

    for {label, components} <- expect["world"] || %{}, {name, data} <- components do
      assert OdgnEcs.get(engine.world, id(engine.world, label), name) == data,
             "#{label}'s #{name}"
    end

    engine
  end

  defp run_step(%{"save" => name} = s, engine, _ctx) do
    expect = s["expect"] || %{}

    case OdgnEcsTalk.save(engine.talk) do
      {:ok, cp} ->
        refute expect["error"], "save should have failed"
        Process.put({:checkpoint, name}, cp)

      {:error, err} ->
        assert expect["error"] == true, "save failed: #{inspect(err)}"
    end

    engine
  end

  defp run_step(%{"restore" => name} = s, engine, ctx) do
    expect = s["expect"] || %{}
    cp = Process.get({:checkpoint, name})

    extra =
      []
      |> maybe_put(:mismatch, parse_mismatch(s["on_mismatch"]))
      |> maybe_put(:allow_loss, s["allow_loss"])
      |> maybe_put(:keep_mailbox, s["keep_mailbox"])
      |> maybe_put(:scripts, s["scripts"])

    case OdgnEcsTalk.restore(engine.world, cp, ctx.restore_opts.(extra)) do
      {:error, err} ->
        assert expect["error"] == true, "restore failed: #{inspect(err)}"
        engine

      {:ok, restored} ->
        refute expect["error"], "restore should have failed"
        OdgnEcsTalk.close(engine.talk)

        tags =
          for p <- restored.pending do
            tag = Values.from_value(hd(p.args))
            Process.put({:pending_tag, tag}, p)
            tag
          end

        if Map.has_key?(expect, "pending") do
          assert tags == expect["pending"], "pending"
        end

        if Map.has_key?(expect, "reloaded") do
          assert restored.reloaded == expect["reloaded"], "reloaded"
        end

        %{engine | talk: restored.talk}
    end
  end

  defp run_step(%{"settle" => entries}, engine, _ctx) do
    for entry <- entries do
      tag = entry["tag"]
      pending = Process.get({:pending_tag, tag})

      if entry["adopt"] do
        ref = make_ref()
        :ok = OdgnEcsTalk.settle(engine.talk, pending.call, {:adopt, ref})
        Process.put({:adopted_tag, tag}, ref)
      else
        :ok =
          OdgnEcsTalk.settle(
            engine.talk,
            pending.call,
            {:answer, Values.to_value(entry["answer"])}
          )
      end
    end

    engine
  end

  defp run_step(%{"answer_adopted" => %{"tag" => tag, "answer" => answer}}, engine, _ctx) do
    ref = Process.get({:adopted_tag, tag})
    :ok = NorthTalk.answer(engine.talk.owner, ref, Values.to_value(answer))
    engine
  end

  defp run_step(%{"pump" => at} = s, engine, ctx) do
    expect = s["expect"] || %{}
    now = DateTime.add(@epoch, at, :millisecond)
    :ok = OdgnEcs.begin(engine.world)

    outcome =
      case OdgnEcsTalk.pump_until_idle(engine.talk, now) do
        {:ok, _} = ok ->
          :ok = OdgnEcs.commit(engine.world)
          ok

        {:error, _} = err ->
          :ok = OdgnEcs.rollback(engine.world)
          err
      end

    case outcome do
      {:error, err} ->
        assert expect["error"] == true, "pump failed: #{inspect(err)}"

      {:ok, _} ->
        refute expect["error"], "pump should have failed"
    end

    if Map.has_key?(expect, "log") do
      assert ctx.take_log.() == expect["log"], "log"
    end

    for {label, components} <- expect["world"] || %{}, {name, data} <- components do
      assert OdgnEcs.get(engine.world, id(engine.world, label), name) == data,
             "#{label}'s #{name}"
    end

    engine
  end

  defp run_step(%{"prune_receipts" => raw} = s, engine, _ctx) do
    opts =
      Enum.flat_map(raw, fn
        {"keys", keys} -> [keys: keys]
        {"before_world_time", ms} -> [before_world_time: ms]
      end)

    {:ok, pruned} = OdgnEcsEngine.prune_receipts(engine, opts)
    if Map.has_key?(s, "expect"), do: assert(pruned == s["expect"])
    engine
  end

  defp run_step(
         %{"advance" => ms, "expect" => %{"argument_error" => true} = expect},
         engine,
         _ctx
       ) do
    assert_raise ArgumentError, fn -> OdgnEcsEngine.advance(engine, ms) end
    assert take(:steps) == []

    if Map.has_key?(expect, "world_time"),
      do: assert(OdgnEcsEngine.world_time(engine) == expect["world_time"])

    if Map.has_key?(expect, "stored_world_time"),
      do: assert(Tables.world_time(engine.world) == expect["stored_world_time"])

    engine
  end

  defp run_step(%{"advance" => ms} = s, engine, _ctx) do
    engine = OdgnEcsEngine.advance(engine, ms)
    steps = take(:steps)
    expected = s["expect"]

    assert length(steps) == length(expected),
           "advance #{ms} ran #{length(steps)} Steps: #{inspect(steps)}"

    for {result, expect} <- Enum.zip(steps, expected), do: check_step(engine, expect, result)

    if Map.has_key?(s, "world_time"),
      do: assert(OdgnEcsEngine.world_time(engine) == s["world_time"])

    if Map.has_key?(s, "stored_world_time"),
      do: assert(Tables.world_time(engine.world) == s["stored_world_time"])

    check_deadline(engine, s)
    engine
  end

  defp step_opts(s) do
    opts = []
    opts = if Map.has_key?(s, "at"), do: Keyword.put(opts, :at, s["at"]), else: opts

    opts =
      if Map.has_key?(s, "idempotency_key"),
        do: Keyword.put(opts, :idempotency_key, s["idempotency_key"]),
        else: opts

    if Map.has_key?(s, "receipt_result"),
      do: Keyword.put(opts, :receipt_result, s["receipt_result"]),
      else: opts
  end

  # -- Building ---------------------------------------------------------------

  defp engine(spec, c, backend) do
    {:ok, world} =
      case backend do
        :sqlite -> OdgnEcs.open(":memory:")
        :memory -> OdgnEcs.open()
        :portable -> OdgnEcs.open(":memory:", backend: OdgnEcsTalk.PortableBackend)
        :mnesia -> OdgnEcs.open(backend: OdgnEcs.Mnesia)
      end

    world =
      Enum.reduce(
        OdgnEcsTalk.components() ++ Enum.map(spec["components"], &component/1),
        world,
        fn comp, w -> elem(OdgnEcs.define(w, comp), 1) end
      )

    {:ok, world, _} = OdgnEdl.load(world, spec["edl"])

    # Output goes to a transactional Host collection in the World, so a Segment
    # or Step that rolls back sends nothing across every backend.
    :ok = OdgnEcs.define_collection(world, "step_output", :int)
    :ok = OdgnEcs.define_collection(world, "host_log", :int)
    seq = :atomics.new(1, [])
    log_seq = :atomics.new(1, [])
    {:ok, followups} = Agent.start_link(fn -> [] end)

    on_show = fn eid, text ->
      key = :atomics.add_get(seq, 1, 1)
      :ok = OdgnEcs.host_put(world, "step_output", key, [eid, text])
    end

    take_shown = fn ->
      if Process.delete(:fail_first_output), do: raise("The case rejects the first Step output")
      {:ok, rows} = OdgnEcs.host_scan(world, "step_output")

      for {key, _} <- rows do
        :ok = OdgnEcs.host_delete(world, "step_output", key)
      end

      for {_, value} <- rows, do: value
    end

    take_log = fn ->
      {:ok, rows} = OdgnEcs.host_scan(world, "host_log")

      for {key, _} <- rows do
        :ok = OdgnEcs.host_delete(world, "host_log", key)
      end

      for {_, value} <- rows, do: value
    end

    port_capability = fn talk ->
      entity = %{"object" => "entity"}

      Capability.from_functions(
        "port",
        %{
          "record" =>
            {[args: ["text"], cost: 1, mode: :fire_and_forget, segment_bound: true],
             fn [text], _ ->
               key = :atomics.add_get(log_seq, 1, 1)
               :ok = OdgnEcs.host_put(world, "host_log", key, text)
               :noreply
             end},
          "credit" =>
            {[args: [entity, "number"], cost: 1, mode: :fire_and_forget, segment_bound: true],
             fn [thing, amount], _ ->
               with {:ok, eid} <- OdgnEcsTalk.require_current(talk, Values.from_value(thing)) do
                 current = OdgnEcs.get(world, eid, "stats") || %{}
                 gold = (current["gold"] || 0) + Values.from_value(amount)
                 :ok = OdgnEcs.put(world, eid, "stats", %{"gold" => gold})
                 :noreply
               end
             end},
          "queueFollowup" =>
            {[args: ["text"], cost: 1, mode: :fire_and_forget],
             fn [msg], _ ->
               Agent.update(followups, &[msg | &1])
               :noreply
             end},
          "emitBroadcast" =>
            {[args: ["text"], cost: 1, mode: :fire_and_forget],
             fn [msg], _ ->
               case OdgnEcsTalk.broadcast(talk, msg) do
                 {:ok, _} -> :noreply
                 {:error, _} -> :noreply
               end
             end},
          "prompt" =>
            {[args: ["text"], result: "text", cost: 1, mode: :suspending],
             fn [_tag], _ ->
               {:defer, make_ref()}
             end}
        },
        coordinator: fn _ -> talk.segment_coordinator end
      )
    end

    Process.put(:steps, [])

    scripts = if Map.has_key?(c, "scripts"), do: c["scripts"], else: spec["scripts"]
    world_access = parse_world_access(Map.get(c, "world_access", "full"))
    talk = start_adapter(world, scripts, on_show, world_access, port_capability)
    systems = Enum.map(spec["systems"] || [], &system/1)
    :ok = OdgnEcs.System.arm(world, systems, 0)

    engine_opts = [
      world_time: Map.get(c, "world_time", 0),
      systems: systems,
      timers: %{"host" => fn step, timer -> Timers.remove(step.world, timer) end},
      output: take_shown,
      on_step: fn result ->
        Process.put(:steps, Process.get(:steps) ++ [result])
      end
    ]

    if c["expect_init_error"] == "argument_error" do
      assert_raise ArgumentError, fn -> OdgnEcsEngine.new(world, talk, engine_opts) end
      assert Tables.world_time(world) == 0
      OdgnEcs.close(world)
      :init_error_checked
    else
      engine = OdgnEcsEngine.new(world, talk, engine_opts)

      restore_opts = fn extra ->
        Keyword.merge(
          [
            on_show: on_show,
            world_access: world_access,
            limits: [fuel_per_run: 5_000],
            capabilities: [&OdgnEcsTalk.Timers.capability/1, port_capability]
          ],
          extra
        )
      end

      {engine,
       %{
         followups: followups,
         restore_opts: restore_opts,
         take_log: take_log,
         take_shown: take_shown
       }}
    end
  end

  defp parse_world_access("full"), do: :full
  defp parse_world_access("read-only"), do: :read_only
  defp parse_world_access("none"), do: :none

  defp maybe_put(opts, _key, nil), do: opts
  defp maybe_put(opts, key, val), do: Keyword.put(opts, key, val)

  defp parse_mismatch(nil), do: nil
  defp parse_mismatch("reject"), do: :reject
  defp parse_mismatch("reload changed"), do: :reload_changed
  defp parse_mismatch("variables only"), do: :variables_only

  defp start_adapter(_world, nil, _on_show, _world_access, _port), do: nil

  defp start_adapter(world, scripts, on_show, world_access, port_capability) do
    {:ok, talk} =
      OdgnEcsTalk.start(world,
        on_show: on_show,
        world_access: world_access,
        limits: [fuel_per_run: 5_000],
        capabilities: [&OdgnEcsTalk.Timers.capability/1, port_capability]
      )

    for s <- scripts do
      :ok =
        case s do
          %{"atom" => atom} ->
            OdgnEcsTalk.load_atom_script(talk, atom, s["source"])

          %{"entity" => label} ->
            OdgnEcsTalk.load_entity_script(talk, id(world, label), s["source"])

          %{"script" => name} ->
            OdgnEcsTalk.load_script(talk, name, s["source"])

          %{"service" => name} ->
            OdgnEcsTalk.load_service_script(talk, name, s["source"])
        end
    end

    talk
  end

  defp component(%{"name" => name, "columns" => columns}) do
    %Component{
      name: name,
      columns:
        for col <- columns do
          %Column{
            name: col["name"],
            type: String.to_existing_atom(col["type"]),
            default: col["default"]
          }
        end
    }
  end

  # A case's System delivers its message to each entity it selects
  defp system(s) do
    %OdgnEcs.System{
      name: s["name"],
      every: s["every"],
      query: query(s["query"] || %{}),
      run: fn eids, step ->
        for eid <- eids,
            do: {:ok, _} = OdgnEcsEngine.deliver(step, %Delivery{to: eid, message: s["deliver"]})
      end
    }
  end

  defp query(q),
    do: Enum.flat_map(q, fn {"with", names} -> [with: names] end)

  defp id(world, label), do: OdgnEdl.entity_named(world, label) || flunk("No entity #{label}")

  defp take(key) do
    value = Process.get(key)
    Process.put(key, [])
    value
  end

  # -- Inputs -----------------------------------------------------------------

  defp input(engine, %{"deliver" => ds}), do: Enum.map(ds, &delivery(engine, &1))

  defp input(engine, %{"fail" => ds}) do
    fn step ->
      for d <- ds, do: {:ok, _} = OdgnEcsEngine.deliver(step, delivery(engine, d))
      OdgnEcsEngine.pump(step)
      raise "the case's input fails"
    end
  end

  defp input(engine, %{"decide_until_veto" => ds}) do
    fn step ->
      Enum.reduce_while(ds, "passed", fn d, acc ->
        {:ok, pending} =
          OdgnEcsEngine.deliver(step, %{delivery(engine, d) | asks: :decide})

        OdgnEcsEngine.pump(step)

        case OdgnEcsTalk.outcome(pending) do
          {:vetoed, _} = vetoed -> {:halt, outcome(engine, vetoed)}
          _ -> {:cont, acc}
        end
      end)
    end
  end

  defp input(engine, %{"ask" => d}) do
    fn step ->
      answered = fn _step, o -> Process.put(:answered, outcome(engine, o)) end

      case OdgnEcsEngine.ask(step, delivery(engine, d), %{input: d["message"]}, answered) do
        :waiting -> "waiting"
        _ -> Process.delete(:answered)
      end
    end
  end

  defp delivery(engine, d) do
    %Delivery{
      to:
        case d["to"] do
          %{"service" => name} -> {:service, name}
          label -> id(engine.world, label)
        end,
      message: d["message"],
      args: Enum.map(d["args"] || [], &arg(engine, &1)),
      asks: String.to_existing_atom(d["asks"] || "deliver")
    }
  end

  defp batch_item(engine, d) do
    args = Enum.map(d["args"] || [], &arg(engine, &1))
    base = %{message: d["message"], args: args}

    cond do
      d["broadcast"] == true -> Map.put(base, :broadcast, true)
      is_binary(d["service"]) -> Map.put(base, :service, d["service"])
      is_binary(d["script"]) -> Map.put(base, :script, d["script"])
      true -> Map.put(base, :to, id(engine.world, d["to"]))
    end
  end

  defp ceil_world_ms(dt) do
    us = DateTime.diff(dt, @epoch, :microsecond)
    ms = div(us, 1_000)
    if rem(us, 1_000) > 0, do: ms + 1, else: ms
  end

  defp arg(engine, %{"$ref" => label}),
    do: OdgnEcsTalk.handle(engine.talk, id(engine.world, label))

  defp arg(_engine, v), do: v

  # -- Checks -----------------------------------------------------------------

  defp check_step(engine, expect, result) do
    answered = Process.delete(:answered)

    case result do
      {:error, _} ->
        assert expect["error"] == true, "the Step failed: #{inspect(result)}"

      {:ok, out} ->
        refute expect["error"], "the Step committed"
        labels = labels(engine.world)
        check(expect, "result", out.result)
        check(expect, "answered", answered)
        check(expect, "world_time", out.world_time)
        check(expect, "stored_world_time", Tables.world_time(engine.world))
        check(expect, "deduplicated", Map.get(out, :deduplicated))

        if Map.has_key?(expect, "receipt") do
          receipt =
            case Map.get(out, :receipt) do
              nil ->
                nil

              r ->
                base = %{
                  "key" => r.key,
                  "world_time" => r.world_time,
                  "has_result" => r.has_result
                }

                if r.has_result, do: Map.put(base, "result", r.result), else: base
            end

          assert receipt == expect["receipt"], "receipt"
        end

        check(expect, "output", for([eid, text] <- out.output || [], do: [labels[eid], text]))

        check(
          expect,
          "changes",
          for(
            {eid, name, kind, data} <- out.changes,
            do: [labels[eid], name, to_string(kind), data]
          )
        )
    end

    for {label, components} <- expect["world"] || %{}, {name, data} <- components do
      assert OdgnEcs.get(engine.world, id(engine.world, label), name) == data,
             "#{label}'s #{name}"
    end
  end

  defp check(expect, key, actual) do
    if Map.has_key?(expect, key), do: assert(actual == expect[key], key)
  end

  defp check_deadline(engine, s) do
    key = if Map.has_key?(s, "advance"), do: s, else: s["expect"]

    if Map.has_key?(key, "next_deadline"),
      do: assert(OdgnEcsEngine.next_deadline(engine) == key["next_deadline"], "next_deadline")
  end

  defp labels(world) do
    for eid <- OdgnEcs.query(world, with: ["edl_definition"]), into: %{} do
      {eid, OdgnEcs.get(world, eid, "edl_definition")["name"]}
    end
  end

  # An outcome as the cases write it
  defp outcome(_engine, {:replied, v}), do: %{"replied" => plain(v)}
  defp outcome(_engine, :passed), do: "passed"
  defp outcome(_engine, {:vetoed, reason}), do: %{"vetoed" => plain(reason)}
  defp outcome(_engine, {:failed, _}), do: "failed"
  defp outcome(_engine, :waiting), do: "waiting"

  defp plain(v), do: OdgnEcsTalk.Values.from_value(v)
end
