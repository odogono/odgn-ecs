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

  @cases File.read!(Path.join(@root, "cases.json")) |> Jason.decode!()
  if @cases == [], do: raise("No manifest cases")

  for fixture <- @cases do
    @fixture fixture
    test fixture["name"] do
      fixture = @fixture
      {:ok, c} = OdgnEdl.compose(fixture["edl"])
      access = Map.fetch!(%{nil => :full, "none" => :none}, fixture["worldAccess"])

      result =
        Manifests.generate(c,
          components: components(),
          messages: Map.get(fixture, "messages", []),
          world_access: access
        )

      case fixture["diagnostics"] do
        [] ->
          expected =
            if file = fixture["expected"] do
              [
                %{
                  owner: %{kind: :entity, index: 0},
                  src: fixture["src"],
                  json: read("expected/" <> file)
                }
              ]
            else
              []
            end

          assert result == {:ok, expected}

        kinds ->
          assert {:error, errors} = result
          assert Enum.map(errors, &Atom.to_string(&1.kind)) == kinds
          if fixture["details"], do: assert(Enum.map(errors, & &1.message) == fixture["details"])

          if "missing_definition" in kinds do
            assert %{owner: %{name: "bad"}, location: %{line: 1}, message: message} =
                     List.last(errors)

            assert message =~ "absent"
          end

          if "invalid_path" in kinds, do: assert(hd(errors).owner == %{kind: :entity, index: 0})
      end
    end
  end

  test "reject invalid UTF-8 before encoding" do
    {:ok, c} = OdgnEdl.compose("entity {}")
    bad = <<255>>

    for field <- [
          %{"name" => bad},
          %{"description" => bad},
          %{"examples" => [bad]},
          %{"args" => [%{"literal" => bad}]},
          %{"args" => [%{"map" => [%{"key" => bad, "shape" => "text"}]}]}
        ] do
      assert {:error, [%{kind: :invalid_message}]} =
               Manifests.generate(c, messages: [Map.merge(%{"name" => "sample"}, field)])
    end
  end

  test "decimal fractional place limit" do
    {:ok, c} = OdgnEdl.compose("entity {}")

    for places <- [6176, 6177] do
      literal = %{"$dec" => "0." <> String.duplicate("0", places - 1) <> "1"}

      result =
        Manifests.generate(c,
          messages: [%{"name" => "sample", "args" => [%{"literal" => literal}]}]
        )

      if places == 6176,
        do: assert(result == {:ok, []}),
        else: assert({:error, [%{kind: :invalid_message}]} = result)
    end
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
