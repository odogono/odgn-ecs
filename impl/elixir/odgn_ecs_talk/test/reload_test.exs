defmodule OdgnEcsTalk.ReloadTest do
  use ExUnit.Case, async: true
  import OdgnEcsTalk.Case
  alias OdgnEcs.Reload
  alias OdgnEcsTalk.PortableBackend

  @external_resource Path.expand("../../../../corpus/reload/batch.json", __DIR__)
  @fixture JSON.decode!(File.read!(@external_resource))
  @edl "def script {src: string}\n" <> @fixture["edl"]
  @candidate %{edl: String.replace(@edl, "hp:10", "hp:20"), scripts: @fixture["scripts"]}

  setup context do
    world =
      case context[:backend] do
        :mnesia ->
          world(@edl, backend: OdgnEcs.Mnesia)

        :memory ->
          world(@edl, backend: OdgnEcs.Memory)

        _ ->
          base = world(@edl)
          %{base | backend: PortableBackend, state: %{mod: base.backend, inner: base.state}}
      end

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

    talk = talk(world, capabilities: [prompt])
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

      if world.backend == PortableBackend do
        Process.put({PortableBackend, :fail_write}, true)
        assert {:failed, _} = Reload.apply(session, plan)
      end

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
