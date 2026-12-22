defmodule OdgnEcs.CatalogueTest do
  use ExUnit.Case, async: true

  alias OdgnEcs.{Catalogue, Column, Component, Corpus, Error}

  @column_types Map.new(Column.types(), &{Atom.to_string(&1), &1})
  @on_delete_actions Map.new(Column.on_delete(), &{Atom.to_string(&1), &1})

  defp build_component(raw) do
    columns =
      for col <- raw["columns"] do
        %Column{
          name: col["name"],
          type: Map.get(@column_types, col["type"], String.to_atom(col["type"])),
          optional: Map.get(col, "optional", true),
          unique: Map.get(col, "unique", false),
          default: Map.get(col, "default", nil),
          index: Map.get(col, "index", false),
          case_insensitive: Map.get(col, "case_insensitive", false),
          on_delete:
            case Map.get(col, "on_delete", "restrict") do
              s when is_binary(s) -> Map.get(@on_delete_actions, s, String.to_atom(s))
              other -> other
            end
        }
      end

    %Component{
      name: raw["name"],
      columns: columns,
      play_state: Map.get(raw, "play_state", false),
      buildable: Map.get(raw, "buildable", false)
    }
  end

  for {path, label, spec} <- Corpus.suite!("catalogue") do
    @external_resource path

    describe label do
      for c <- spec["cases"] do
        @c c
        test c["name"] do
          case @c["kind"] do
            "export" ->
              defs = Enum.map(@c["components"], &build_component/1)
              assert {:ok, json} = Catalogue.export(defs)
              assert json == @c["expect_json"]
              assert {:ok, %{version: version, components: reparsed}} = Catalogue.parse(json)
              assert version == Catalogue.version()
              assert Catalogue.export!(reparsed) == @c["expect_json"]

            "export_error" ->
              defs = Enum.map(@c["components"], &build_component/1)
              expected = String.to_existing_atom(@c["expect_error"])
              assert {:error, %Error{kind: ^expected}} = Catalogue.export(defs)

            "parse" ->
              assert {:ok, %{version: version, components: comps}} = Catalogue.parse(@c["input"])
              assert version == @c["expect_version"]
              assert comps == Enum.map(@c["expect_components"], &build_component/1)

              if @c["expect_json"] do
                assert Catalogue.export!(comps) == @c["expect_json"]
              end

            "parse_error" ->
              expected = String.to_existing_atom(@c["expect_error"])
              assert {:error, %Error{kind: ^expected}} = Catalogue.parse(@c["input"])
          end
        end
      end
    end
  end

  describe "Elixir catalogue helpers" do
    test "export!/1 and parse!/1 raise OdgnEcs.Error on invalid input" do
      assert_raise Error, fn -> Catalogue.export!([%Component{name: "1bad", columns: []}]) end
      assert_raise Error, fn -> Catalogue.parse!("{bad") end
    end

    test "normalises atom keys in json defaults and rejects tuples, structs, colliding keys and invalid UTF-8" do
      comp = %Component{
        name: "meta",
        columns: [%Column{name: "data", type: :json, default: %{b: 1, a: 2}}]
      }

      json = Catalogue.export!([comp])
      assert {:ok, %{components: [parsed]}} = Catalogue.parse(json)
      assert hd(parsed.columns).default == %{"a" => 2, "b" => 1}

      bad_cases = [
        {:tuple, 1},
        %Date{year: 2026, month: 1, day: 1},
        %{:a => 1, "a" => 2},
        <<0xFF, 0xFE>>
      ]

      for bad <- bad_cases do
        c = %Component{name: "bad", columns: [%Column{name: "data", type: :json, default: bad}]}
        assert {:error, %Error{kind: :invalid_value}} = Catalogue.export([c])
      end
    end

    test "round-trips definitions from an open World" do
      {:ok, world} = OdgnEcs.open()

      try do
        stats = %Component{
          name: "stats",
          play_state: true,
          columns: [%Column{name: "hp", type: :int, optional: false, default: 10}]
        }

        {:ok, world} = OdgnEcs.define(world, stats)
        exported = world |> OdgnEcs.definitions() |> Map.values() |> Catalogue.export!()
        assert %{version: 1, components: [^stats]} = Catalogue.parse!(exported)
      after
        OdgnEcs.close(world)
      end
    end
  end
end
