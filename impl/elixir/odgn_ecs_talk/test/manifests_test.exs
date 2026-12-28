defmodule OdgnEcsTalk.ManifestsTest do
  use ExUnit.Case, async: true
  alias OdgnEcsTalk.Manifests

  @root Path.expand("../../../../corpus/manifests", __DIR__)
  defp read(file), do: File.read!(Path.join(@root, file))
  defp components, do: OdgnEcs.Catalogue.parse!(read("components.json")).components

  test "canonical bytes and direct owners in both modes" do
    {:ok, c} = OdgnEdl.compose(read("world.edl"), path: Path.join(@root, "world.edl"))

    {:ok, strict} =
      Manifests.generate(c,
        components: components(),
        strict: true,
        world_access: :read_only,
        messages: Jason.decode!(read("messages.json"))
      )

    assert strict == [
             %{
               owner: %{kind: :atom, name: "gate"},
               src: "shared.talk",
               json: read("expected/gate.json")
             },
             %{
               owner: %{kind: :atom, name: "chest"},
               src: "shared.talk",
               json: read("expected/chest.json")
             },
             %{
               owner: %{kind: :entity, name: "north"},
               src: "edits/north.talk",
               json: read("expected/north.json")
             },
             %{
               owner: %{kind: :entity, index: 2},
               src: "../inspect.talk",
               json: read("expected/anonymous.json")
             }
           ]

    {:ok, default} = Manifests.generate(c, components: components())

    assert default ==
             Enum.map(strict, fn m -> %{m | json: read("expected/#{m.owner.kind}.json")} end)
  end

  test "an entry in memory needs no Script file and no World grant" do
    {:ok, c} =
      OdgnEdl.compose(~s(def script { src: string } entity { script {src: "../no.talk"} }))

    assert {:ok, [%{src: "../no.talk", json: json}]} = Manifests.generate(c, world_access: :none)
    assert [%{"name" => "clock"}] = Jason.decode!(json)["grants"]
  end

  test "collect independent errors without publishing partial output" do
    {:ok, c} =
      OdgnEdl.compose(
        ~s(def position { x: string } def script { src: string } atom good {script {src: "a"}} entity bad { absent {} })
      )

    assert {:error, errors} =
             Manifests.generate(c,
               components: components(),
               messages: [
                 %{"name" => "open"},
                 %{"name" => "open"},
                 %{"name" => "drop", "receivers" => ["unknown"]},
                 %{"name" => "give:to:", "args" => ["number"]},
                 %{"name" => "foo", "args" => [%{"list" => "bogus"}]},
                 %{"name" => "on"}
               ]
             )

    assert Enum.frequencies_by(errors, & &1.kind) == %{
             invalid_message: 5,
             invalid_definition: 1,
             missing_definition: 1
           }

    assert %{owner: %{name: "bad"}, location: %{line: 1}, message: message} = List.last(errors)
    assert message =~ "absent"
  end

  test "empty declarations produce no bindings and paths require a common base" do
    {:ok, empty} = OdgnEdl.compose(~s(def script {src: string} entity {script {src: ""}}))
    assert {:ok, []} = Manifests.generate(empty)

    {:ok, unanchored} =
      OdgnEdl.compose(~s(def script {src: string} entity {script {src: "/game/look.talk"}}))

    assert {:error, [%{kind: :invalid_path, owner: %{kind: :entity, index: 0}}]} =
             Manifests.generate(unanchored)
  end

  test "reordering message declarations leaves the bytes unchanged" do
    {:ok, c} = OdgnEdl.compose(read("world.edl"), path: Path.join(@root, "world.edl"))
    messages = Jason.decode!(read("messages.json"))
    opts = [components: components(), strict: true, world_access: :read_only]
    assert {:ok, [gate | _] = first} = Manifests.generate(c, [messages: messages] ++ opts)
    assert gate.json == read("expected/gate.json")
    assert {:ok, ^first} = Manifests.generate(c, [messages: Enum.reverse(messages)] ++ opts)
  end
end
