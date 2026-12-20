defmodule OdgnEcsTalk.ReloadTest do
  use ExUnit.Case, async: true
  import OdgnEcsTalk.Case
  alias OdgnEcs.Reload
  alias OdgnEcsTalk.PortableBackend

  @external_resource Path.expand("../../../../corpus/reload/batch.json", __DIR__)
  @fixture JSON.decode!(File.read!(@external_resource))
  unless match?([_ | _], @fixture["cases"]), do: raise("corpus/reload/batch.json has no cases")
  @edl "def script {src: string}\n" <> @fixture["edl"]
  @candidate %{edl: String.replace(@edl, "hp:10", "hp:20"), scripts: @fixture["scripts"]}

  setup context do
    if context[:replay], do: :ok, else: open_session(context)
  end

  defp open_session(context) do
    base =
      case context[:backend] do
        :mnesia ->
          world(@edl, backend: OdgnEcs.Mnesia)

        :memory ->
          world(@edl, backend: OdgnEcs.Memory)

        _ ->
          world(@edl)
      end

    world = %{base | backend: PortableBackend, state: %{mod: base.backend, inner: base.state}}
    host = self()

    prompt = fn _ ->
      NorthTalk.Capability.from_functions("io", %{
        "prompt" =>
          {[args: ["text"], result: "text", cost: 1, mode: :suspending],
           fn [_], _ ->
             send(host, :prompt)
             {:defer, :answer}
           end}
      })
    end

    talk = talk(world, capabilities: [prompt], owner: context[:owner])
    :ok = OdgnEcsTalk.load_scripts(talk, &Map.fetch!(@fixture["sources"], &1))
    {:ok, composition} = OdgnEdl.compose(@edl)

    session =
      Reload.new(world,
        composition: composition,
        adapter: talk,
        script_sources: @fixture["sources"]
      )

    :ok =
      OdgnEcsTalk.load_service_script(
        talk,
        "clockProbe",
        "on tickLater\n wait 200 ms\n return 9\nend tickLater"
      )

    {:ok, timer} = OdgnEcsTalk.request_service(talk, "clockProbe", "tickLater", [], now())
    {:ok, pending} = OdgnEcsTalk.request(talk, id(world, "hero"), "question", [], now())
    {:ok, _} = OdgnEcsTalk.pump_until_idle(talk, now())
    assert_receive :prompt
    %{session: session, world: world, talk: talk, pending: pending, timer: timer}
  end

  defmodule FaultAdapter do
    defstruct [:talk]
    def reload_revision(adapter), do: OdgnEcsTalk.reload_revision(adapter.talk)

    def review_scripts(adapter, world, edits),
      do: OdgnEcsTalk.review_scripts(adapter.talk, world, edits)

    def prepare_scripts(adapter, review) do
      if Process.get(:fault) == :before, do: raise("before reservation")
      OdgnEcsTalk.Reload.prepare(adapter.talk, review, __MODULE__)
    end

    def prepare_reload(group, plan, id) do
      send(self(), {:prepared, id})

      case Process.get(:fault) do
        {:second, first} ->
          # The runtime exposes a single batch operation. Stage a real first
          # replacement in isolation, discard it and simulate the second failure.
          send(self(), {:queued, NorthTalk.send_request!(group, first.name, "inspect", [])})
          %{plan: first_plan} = NorthTalk.preflight_reload!(group, [first])
          prepared = NorthTalk.prepare_reload!(group, first_plan, id)
          %{status: :aborted} = NorthTalk.abort!(prepared)
          :ok = NorthTalk.release_reload_plan(first_plan)
          :ok = NorthTalk.release_reload_attempt(group, id)
          {:error, :second_failed}

        :missing ->
          exit({:timeout, :prepare})

        _ ->
          %{status: :prepared} = NorthTalk.prepare_reload!(group, plan, id)
          exit({:timeout, :prepare})
      end
    end

    def reload_attempt(group, id) do
      send(self(), {:queried, id})

      if Process.get(:fault) == :uncertain,
        do: {:error, %NorthTalk.HostError{code: "instance lost"}},
        else: NorthTalk.reload_attempt(group, id)
    end
  end

  defp fault_plan(session, fault) do
    Process.put(:fault, fault)
    session = %{session | adapter: %FaultAdapter{talk: session.adapter}}
    {:ready, plan} = Reload.preflight(session, @candidate)
    assert Enum.sort(Map.keys(plan.script_review)) == [:changes, :findings]
    {session, plan}
  end

  test "a failure staging the second replacement preserves the first Script and mailbox", %{
    session: session,
    world: world,
    talk: talk,
    pending: pending
  } do
    gate = id(world, "gate")
    ask(talk, gate, "bump")
    first = %{name: "entity:#{gate}", source: @candidate.scripts["gate.talk"]}
    {session, plan} = fault_plan(session, {:second, first})
    assert {:failed, :second_failed} = Reload.apply(session, plan)
    assert OdgnEcs.get(world, gate, "stats")["hp"] == 10
    assert :waiting = OdgnEcsTalk.outcome(pending)
    {:ok, _} = OdgnEcsTalk.pump_until_idle(talk, now())
    assert_received {:queued, queued}
    assert %{value: 14} = NorthTalk.await!(queued, 100)
    assert is_nil(OdgnEcsTalk.reload_attempt_id(talk))
    OdgnEcsTalk.close(talk)
    OdgnEcs.close(world)
  end

  for fault <- [:before, :missing, :timeout, :uncertain, :held] do
    @fault fault
    test "reservation failure or lost reply: #{fault}", %{
      session: session,
      world: world,
      talk: talk
    } do
      {session, plan} = fault_plan(session, @fault)
      if @fault == :held, do: :ets.insert(talk.table, {:reload_attempt, "previous"})
      result = Reload.apply(session, plan)

      case @fault do
        :held ->
          assert {:stale, :attempt_held} = result
          assert OdgnEcsTalk.reload_attempt_id(talk) == "previous"

        :uncertain ->
          assert {:recovery_required, _} = result
          id = OdgnEcsTalk.reload_attempt_id(talk)
          assert %{status: :prepared} = NorthTalk.reload_attempt!(talk.group, id)

        :timeout ->
          assert {:applied, _, _} = result
          assert is_nil(OdgnEcsTalk.reload_attempt_id(talk))

        _ ->
          assert {:failed, _} = result
          assert is_nil(OdgnEcsTalk.reload_attempt_id(talk))
          assert {:ready, _} = Reload.preflight(session, @candidate)
      end

      if @fault in [:missing, :timeout, :uncertain] do
        assert_received {:prepared, id}
        assert_received {:queried, ^id}
        refute_received {:prepared, _}
      end

      assert OdgnEcs.get(world, id(world, "gate"), "stats")["hp"] ==
               if(@fault == :timeout, do: 20, else: 10)

      assert OdgnEcs.recovery_required?(world) == (@fault == :uncertain)
      OdgnEcsTalk.close(talk)
      OdgnEcs.close(world)
    end
  end

  test "unowned paths and missing source evidence give one eligibility diagnostic", %{
    world: world,
    session: session,
    talk: talk
  } do
    assert {:restart_required,
            [
              %{
                kind: :script_changed,
                message: "Script compatibility requires runtime verification."
              }
            ]} = Reload.preflight(session, %{scripts: %{"unknown.talk" => "on broken"}})

    missing = Reload.new(world, adapter: talk, composition: session.composition)

    assert {:restart_required, [%{kind: :missing_script_source}]} =
             Reload.preflight(missing, @candidate)

    OdgnEcsTalk.close(talk)
    OdgnEcs.close(world)
  end

  # The public owner consumes Trace frames. Observe them at its transport
  # boundary while using the real reactor for every exchange.
  defmodule Traced do
    @behaviour NorthTalk.Transport
    alias NorthTalk.{Binary, Transport}
    defstruct [:wasm, :host]

    @impl true
    def start(opts) do
      {:ok, wasm} = Transport.Wasi.start([])
      {:ok, %__MODULE__{wasm: wasm, host: opts[:host]}}
    end

    @impl true
    def stop(t), do: Transport.stop(t.wasm)
    @impl true
    def memory_bytes(t), do: Transport.memory_bytes(t.wasm)
    @impl true
    def exchange(t, frame) do
      frame =
        case Jason.decode(frame) do
          {:ok, %{"m" => "new-group"} = request} -> Jason.encode!(Map.put(request, "trace", true))
          _ -> frame
        end

      with {:ok, bytes} = reply <- Transport.exchange(t.wasm, frame) do
        decoded = if Binary.binary?(bytes), do: Binary.decode(bytes), else: Jason.decode!(bytes)
        lines = decoded["trace"] || decoded["ok"]["trace"]
        if lines not in [nil, [], ""], do: send(t.host, {:trace, lines})
        reply
      end
    end
  end

  defp traces(acc \\ []) do
    receive do
      {:trace, lines} -> traces([lines | acc])
    after
      0 -> Enum.reverse(acc)
    end
  end

  defp replay(mode) do
    {:ok, owner} =
      NorthTalk.start_link(drive: :manual, fuel_slice: 0, transport: Traced, host: self())

    %{talk: talk, world: world, session: session, pending: pending} =
      open_session(%{owner: owner})

    hero = "entity:#{id(world, "hero")}"
    first = NorthTalk.send_request!(talk.group, hero, "mark", ["gate"])
    :ok = NorthTalk.answer(owner, :answer, "yes")
    last = NorthTalk.send_request!(talk.group, hero, "mark", ["lamp"])
    before = traces()
    assert before != []

    if mode != :control do
      revision = OdgnEcsTalk.reload_revision(talk)
      assert {:ready, plan} = Reload.preflight(session, @candidate)

      assert {:restart_required, _} =
               Reload.preflight(session, %{scripts: %{"lamp.talk" => "on broken"}})

      assert [] == traces()
      assert revision == OdgnEcsTalk.reload_revision(talk)
      if mode == :apply, do: assert({:applied, _, _} = Reload.apply(session, plan))
    end

    {:ok, deadline} = OdgnEcsTalk.pump_until_idle(talk, now())
    assert {:replied, "yes"} = OdgnEcsTalk.outcome(pending)

    order =
      for _ <- 1..3 do
        assert_received {:show, _, message}
        message
      end

    refute_received {:show, _, _}
    refute_received :prompt

    result = %{
      order: order,
      deadline: deadline,
      ids: [first.delivery, last.delivery],
      trace: before ++ traces()
    }

    OdgnEcsTalk.close(talk)
    OdgnEcs.close(world)
    NorthTalk.close(owner)
    traces()
    result
  end

  @tag replay: true
  test "Trace and counters are unchanged by review and delivery order survives publication" do
    control = replay(:control)
    assert replay(:preview) == control
    assert Map.delete(replay(:apply), :trace) == Map.delete(control, :trace)
  end

  defp read(talk) do
    for name <- ["gate", "lamp"], do: value(ask(talk, id(talk.world, name), "inspect"))
  end

  for row <- @fixture["cases"], backend <- [:sqlite, :memory, :mnesia] do
    @tag backend: backend
    @row row
    test "#{backend} Batch Reload preserves a #{row["answer"]} answer through rollback and retry",
         %{
           session: session,
           world: world,
           talk: talk,
           timer: timer,
           pending: pending
         } do
      assert {:restart_required, _} =
               Reload.preflight(session, %{
                 scripts: %{"hero.talk" => "on question\n return 0\nend question"}
               })

      assert {:restart_required, _} =
               Reload.preflight(session, put_in(@candidate, [:scripts, "lamp.talk"], "on broken"))

      assert {:ready, plan} = Reload.preflight(session, @candidate)

      Process.put({PortableBackend, :fail_write}, true)
      assert {:failed, _} = Reload.apply(session, plan)

      assert OdgnEcs.get(world, id(world, "gate"), "stats")["hp"] == 10
      assert read(talk) == @row["before"]
      if @row["answer"] == "queued", do: :ok = NorthTalk.answer(talk.owner, :answer, "yes")

      assert {:ready, %{script_review: %{changes: [_, _]}} = retry} =
               Reload.preflight(session, @candidate)

      assert {:applied, next, %{noop: false, affected_scripts: ["gate.talk", "lamp.talk"]}} =
               Reload.apply(session, retry)

      assert OdgnEcs.get(world, id(world, "gate"), "stats")["hp"] == 20
      assert OdgnEcsTalk.outcome(pending) == :waiting
      assert {:ready, %{script_review: nil}} = Reload.preflight(next, @candidate)
      assert {:ready, again} = Reload.preflight(next, %{scripts: @fixture["again"]})

      assert {:applied, _, %{noop: false, affected_scripts: ["lamp.talk"]}} =
               Reload.apply(next, again)

      assert is_nil(OdgnEcsTalk.reload_attempt_id(talk))
      if @row["answer"] == "host", do: :ok = NorthTalk.answer(talk.owner, :answer, "yes")
      assert {:ok, deadline} = OdgnEcsTalk.pump_until_idle(talk, now())
      assert DateTime.compare(deadline, now(200)) == :eq
      assert :waiting = OdgnEcsTalk.outcome(timer)
      assert OdgnEcsTalk.outcome(pending) == {:replied, "yes"}
      assert read(talk) == @row["after"]
      {:ok, _} = OdgnEcsTalk.pump_until_idle(talk, now(200))
      assert {:replied, 9} = OdgnEcsTalk.outcome(timer)
      refute_received :prompt
      OdgnEcsTalk.close(talk)
      OdgnEcs.close(world)
    end
  end

  test "lost commit acknowledgement leaves the Group reserved", %{
    session: session,
    world: world,
    talk: talk
  } do
    assert {:ready, plan} = Reload.preflight(session, @candidate)
    Process.put({PortableBackend, :lose_commit}, true)
    assert {:recovery_required, _} = Reload.apply(session, plan)
    assert OdgnEcs.get(world, id(world, "gate"), "stats")["hp"] == 20

    assert %{status: :prepared} =
             NorthTalk.reload_attempt!(talk.group, OdgnEcsTalk.reload_attempt_id(talk))

    assert {:error, %NorthTalk.HostError{code: "reload busy"}} = NorthTalk.pump(talk.group)
    OdgnEcsTalk.close(talk)
    OdgnEcs.close(world)
  end

  test "a new active Run stales approval and variable loss requires restart", %{
    world: world,
    talk: talk,
    session: session
  } do
    assert {:restart_required, _} =
             Reload.preflight(session, %{
               scripts: %{"gate.talk" => "on inspect\n return 0\nend inspect"}
             })

    assert {:ready, plan} = Reload.preflight(session, @candidate)
    {:ok, pending} = OdgnEcsTalk.request(talk, id(world, "lamp"), "pauseHere", [], now())
    {:ok, _} = OdgnEcsTalk.pump_until_idle(talk, now())
    assert {:stale, _} = Reload.apply(session, plan)
    assert OdgnEcs.get(world, id(world, "gate"), "stats")["hp"] == 10
    {:ok, _} = OdgnEcsTalk.pump_until_idle(talk, now(100))
    assert {:replied, 7} = OdgnEcsTalk.outcome(pending)
    OdgnEcsTalk.close(talk)
    OdgnEcs.close(world)
  end
end

defmodule OdgnEcsTalk.AtomReloadTest do
  use ExUnit.Case, async: true
  import OdgnEcsTalk.Case
  alias OdgnEcs.Reload

  test "one Atom source replaces every loaded Message Path copy" do
    edl =
      "def script {src: string} atom a {script {src:'a.talk'}} atom b {} entity plain: a {} entity mixed: b a {}"

    world = world(edl)
    talk = talk(world)
    source = "on who\n return 1\nend who"
    :ok = OdgnEcsTalk.load_scripts(talk, fn _ -> source end)
    :ok = OdgnEcsTalk.load_atom_script(talk, "b", "on other\n return 0\nend other")
    {:ok, composition} = OdgnEdl.compose(edl)

    session =
      Reload.new(world,
        composition: composition,
        adapter: talk,
        script_sources: %{"a.talk" => source}
      )

    assert {:ready, %{script_review: %{changes: [_, _]}} = plan} =
             Reload.preflight(session, %{scripts: %{"a.talk" => String.replace(source, "1", "2")}})

    assert {:applied, _, _} = Reload.apply(session, plan)
    for name <- ["plain", "mixed"], do: assert(value(ask(talk, id(world, name), "who")) == 2)
    OdgnEcsTalk.close(talk)
    OdgnEcs.close(world)
  end
end
