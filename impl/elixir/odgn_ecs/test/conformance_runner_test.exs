unless Code.ensure_loaded?(OdgnEcs.ConformanceRunner) do
  Code.require_file("support/conformance_runner.exs", __DIR__)
end

defmodule OdgnEcs.ConformanceRunnerTest do
  use ExUnit.Case, async: true

  alias OdgnEcs.ConformanceRunner

  test "run_store_case returns per-op trace entries and committed state, rolling back dangling transactions" do
    {:ok, world} = OdgnEcs.open()

    try do
      trace =
        ConformanceRunner.run_store_case(
          world,
          %{
            "components" => [
              %{"name" => "stats", "columns" => [%{"name" => "hp", "type" => "int"}]}
            ],
            "entities" => [%{"id" => "a", "components" => %{"stats" => %{"hp" => 10}}}]
          },
          %{
            "ops" => [
              ["put", "a", "stats", %{"hp" => 12}],
              ["put", 999, "stats", %{"hp" => 1}],
              ["query", %{"where" => [["stats", "missing_col", 1]]}],
              ["begin"],
              ["put", "a", "stats", %{"hp" => 99}],
              ["query", %{"select" => ["stats"], "where" => [["stats", "hp", ">", 50]]}]
            ]
          }
        )

      assert trace["entries"] == [
               %{"status" => "ok", "value" => nil},
               %{"status" => "error", "error" => "unknown_entity"},
               %{"status" => "error", "error" => "argument_error"},
               %{"status" => "ok", "value" => nil},
               %{"status" => "ok", "value" => nil},
               %{"status" => "ok", "value" => [[1, %{"stats" => %{"hp" => 99}}]]}
             ]

      assert trace["committed"] == %{
               "changes" => [[1, "stats", "changed", %{"hp" => 12}]],
               "definitions" => [
                 %{
                   "columns" => [
                     %{
                       "case_insensitive" => false,
                       "default" => nil,
                       "index" => false,
                       "name" => "hp",
                       "on_delete" => "restrict",
                       "optional" => true,
                       "type" => "int",
                       "unique" => false
                     }
                   ],
                   "name" => "stats"
                 }
               ],
               "entities" => [[1, %{"stats" => %{"hp" => 12}}]],
               "host_collections" => %{},
               "host_items" => %{},
               "in_transaction" => true
             }
    after
      OdgnEcs.close(world)
    end
  end

  test "inspect_lifetime flags duplicate lifetimes across distinct names even on repeated reads" do
    {:ok, world} = OdgnEcs.open()

    try do
      trace =
        ConformanceRunner.run_store_case(
          world,
          %{"entities" => [%{"id" => "a"}]},
          %{
            "ops" => [
              ["inspect_lifetime", "a", "first"],
              ["inspect_lifetime", "a", "second"],
              ["inspect_lifetime", "a", "second"]
            ]
          }
        )

      assert [
               %{"status" => "ok", "value" => %{"unique_for_name" => true}},
               %{"status" => "ok", "value" => %{"unique_for_name" => false}},
               %{"status" => "ok", "value" => %{"unique_for_name" => false}}
             ] = trace["entries"]
    after
      OdgnEcs.close(world)
    end
  end
end
