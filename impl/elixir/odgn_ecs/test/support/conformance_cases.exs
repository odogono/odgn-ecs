# Runs the shared, language-neutral cases in corpus/ (corpus/README.md), as
# impl/ts/ecs/src/store/__test__/conformance.test.ts does, once per backend.
unless Code.ensure_loaded?(OdgnEcs.ConformanceRunner) do
  Code.require_file("conformance_runner.exs", __DIR__)
end

defmodule OdgnEcs.ConformanceTest do
  use ExUnit.Case, async: true

  alias OdgnEcs.{ConformanceRunner, Corpus, CorpusBackends}

  # The suites whose cases are store ops, checked against a change set
  @op_suites ~w(subscriptions changes references definitions values host inspection)

  # Each suite is read once, then its cases run once per backend
  for {suite, runner} <-
        [{"query", :run_case}] ++
          Enum.map(@op_suites, &{&1, :run_ops}) ++ [{"systems", :run_systems}],
      {file, label, spec} <- Corpus.suite!(suite),
      backend <- CorpusBackends.names() do
    @external_resource file

    describe "#{backend} #{label}" do
      for c <- spec["cases"] do
        test c["name"] do
          Corpus.with_world(unquote(backend), fn world ->
            unquote(runner)(world, unquote(Macro.escape(spec)), unquote(Macro.escape(c)))
          end)
        end
      end
    end
  end

  defp run_case(world, spec, c) do
    query = if c["select"], do: Map.put(c["query"], "select", c["select"]), else: c["query"]
    op = ["query", query, c["expect"]]
    trace = ConformanceRunner.run_store_case(world, spec, %{"ops" => [op]})
    assert length(trace["entries"]) == 1
    assert_entry(op, hd(trace["entries"]), trace, %{})
  end

  defp run_ops(world, spec, c) do
    trace = ConformanceRunner.run_store_case(world, spec, c)
    assert length(trace["entries"]) == length(c["ops"])

    for {op, entry} <- Enum.zip(c["ops"], trace["entries"]) do
      assert_entry(op, entry, trace, %{})
    end

    if expect = c["expect"] do
      ids = trace["ids"]

      expected =
        for [label, name, kind, data] <- expect,
            do: [Map.fetch!(ids, label), name, kind, ConformanceRunner.resolve(data, ids)]

      assert trace["committed"]["changes"] == expected
    end
  end

  defp run_systems(world, spec, c) do
    trace = ConformanceRunner.run_system_case(world, spec, c)
    systems = Map.new(spec["systems"], &{&1["name"], &1["every"]})
    assert length(trace["entries"]) == length(c["ops"])

    for {op, entry} <- Enum.zip(c["ops"], trace["entries"]) do
      assert_entry(op, entry, trace, systems)
    end
  end

  defp assert_entry(["fails", expected_kind, _inner], step, _trace, _systems) do
    assert step == %{"status" => "error", "error" => expected_kind}
  end

  defp assert_entry(["eid", _label, expected], step, _trace, _systems) do
    assert step == %{"status" => "ok", "value" => expected}
  end

  defp assert_entry(["get", _label, _name, expected], step, trace, _systems) do
    assert step == %{
             "status" => "ok",
             "value" => ConformanceRunner.resolve(expected, trace["ids"])
           }
  end

  defp assert_entry(["exists", _label, expected], step, _trace, _systems) do
    assert step == %{"status" => "ok", "value" => expected}
  end

  defp assert_entry(["entities", labels], step, trace, _systems) do
    assert step == %{
             "status" => "ok",
             "value" => Enum.map(labels, &Map.fetch!(trace["ids"], &1))
           }
  end

  defp assert_entry(["query", q, expected], step, trace, _systems) do
    ids = trace["ids"]

    want =
      if Map.has_key?(q, "select") do
        for [label, data] <- expected,
            do: [Map.fetch!(ids, label), ConformanceRunner.resolve(data, ids)]
      else
        Enum.map(expected, &Map.fetch!(ids, &1))
      end

    assert step == %{"status" => "ok", "value" => want}
  end

  defp assert_entry(["changes", expect], step, trace, _systems) do
    ids = trace["ids"]

    expected =
      for [label, name, kind, data] <- expect,
          do: [Map.fetch!(ids, label), name, kind, ConformanceRunner.resolve(data, ids)]

    assert step == %{"status" => "ok", "value" => expected}
  end

  defp assert_entry(["inspect_lifetime", label, _name], step, trace, _systems) do
    assert step == %{
             "status" => "ok",
             "value" => %{
               "id" => Map.fetch!(trace["ids"], label),
               "matches_name" => true,
               "same_as_query" => true,
               "unique_for_name" => true
             }
           }
  end

  defp assert_entry(["inspect_entity", _label, expected], step, trace, _systems) do
    assert step == %{
             "status" => "ok",
             "value" => ConformanceRunner.resolve(expected, trace["ids"])
           }
  end

  defp assert_entry(["inspect_definitions", _query, expected], step, _trace, _systems) do
    assert step == %{"status" => "ok", "value" => expected}
  end

  defp assert_entry(["inspect_entities", _query, expected], step, trace, _systems) do
    assert step == %{
             "status" => "ok",
             "value" => Enum.map(expected, &Map.fetch!(trace["ids"], &1))
           }
  end

  defp assert_entry(["inspect_references", _label, _dir, _page, expected], step, trace, _systems) do
    ids = trace["ids"]

    want =
      Enum.map(expected, fn [holder, component, property, action, target] ->
        %{
          "component" => component,
          "holder_id" => Map.fetch!(ids, holder),
          "holder_ok" => true,
          "on_delete" => action,
          "pending_ok" => true,
          "property" => property,
          "target_id" => Map.fetch!(ids, target),
          "target_ok" => true
        }
      end)

    assert step == %{"status" => "ok", "value" => want}
  end

  defp assert_entry(["inspect_changes", _page, expected], step, trace, _systems) do
    ids = trace["ids"]
    lifetimes = trace["lifetimes"]

    want =
      Enum.map(expected, fn [label, component, kind, data, lifetime] ->
        [
          Map.fetch!(ids, label),
          component,
          kind,
          ConformanceRunner.resolve(data, ids),
          Map.fetch!(lifetimes, lifetime)
        ]
      end)

    assert step == %{"status" => "ok", "value" => want}
  end

  defp assert_entry(["execution_log", _name, _cursor, expected], step, _trace, _systems) do
    assert %{"status" => "ok", "value" => %{"status" => "active", "rows" => rows}} = step

    normalized =
      Enum.map(rows, fn
        %{"type" => "system"} = r ->
          assert r["time_source"] == "caller"
          assert r["context"] == nil

          matches =
            if r["matches"] do
              Enum.map(r["matches"], fn m ->
                assert m["lifetime_ok"] == true
                m["label"]
              end)
            end

          [
            r["sequence"],
            "system",
            r["name"],
            r["at"],
            r["transactional"],
            r["matched"],
            matches,
            r["omitted"]
          ]

        %{"type" => "outcome"} = r ->
          assert r["duration_ok"] == true
          [r["sequence"], "outcome", r["execution"], r["outcome"]]

        %{"type" => "transaction"} = r ->
          [r["sequence"], "transaction", r["execution"], r["outcome"], r["commit"]]

        %{"type" => "change"} = r ->
          [r["sequence"], "change", r["component"], r["commit"]]
      end)

    assert normalized == expected
  end

  defp assert_entry(["recording", _name, _opts, expected], step, trace, _systems) do
    ids = trace["ids"]
    lifetimes = trace["lifetimes"]

    want =
      expected
      |> update_in(["records"], fn records ->
        Enum.map(records, fn row ->
          row =
            row
            |> ConformanceRunner.resolve(ids)
            |> Map.put("type", "change")
            |> Map.update!("id", &Map.fetch!(ids, &1))
            |> Map.update!("lifetime", &Map.fetch!(lifetimes, &1))

          if row["previous"] do
            update_in(row["previous"]["lifetime"], &Map.fetch!(lifetimes, &1))
          else
            row
          end
        end)
      end)
      |> Map.put("error", nil)

    assert step == %{"status" => "ok", "value" => want}
  end

  defp assert_entry(["subscribe", _name, _opts | rest], step, trace, _systems) do
    assert %{"status" => "ok", "value" => %{"items" => items, "matches_fresh" => true}} = step

    case rest do
      [expected] ->
        assert_sub_items(items, expected, trace)

      [] ->
        :ok
    end
  end

  defp assert_entry(["pull_subscription", _name, want], step, trace, _systems) do
    assert %{"status" => "ok", "value" => got} = step
    assert got["status"] == want["status"]

    case want["status"] do
      "resync_required" ->
        assert got["reason"] == want["reason"]

      "ok" ->
        assert got["matches_fresh"] == true
        assert_sub_delta(got["delta"], want["delta"], trace)

      _ ->
        :ok
    end
  end

  defp assert_entry(["resync_subscription", _name, want], step, trace, _systems) do
    assert %{"status" => "ok", "value" => got} = step
    assert got["status"] == want["status"]

    if want["status"] == "ok" do
      assert got["matches_fresh"] == true
      assert_sub_items(got["items"], want["items"], trace)
    end
  end

  defp assert_entry(["inspect_busy", _label], step, _trace, _systems) do
    assert step == %{"status" => "ok", "value" => List.duplicate("busy", 11)}
  end

  defp assert_entry(["host_collections", expected], step, _trace, _systems) do
    assert step == %{"status" => "ok", "value" => expected}
  end

  defp assert_entry(["host_get", _collection, _key, "missing"], step, _trace, _systems) do
    assert step == %{"status" => "ok", "value" => "missing"}
  end

  defp assert_entry(
         ["host_get", _collection, _key, %{"value" => expected}],
         step,
         trace,
         _systems
       ) do
    assert step == %{
             "status" => "ok",
             "value" => %{"value" => ConformanceRunner.resolve(expected, trace["ids"])}
           }
  end

  defp assert_entry(["host_scan", _collection, _opts, expected], step, trace, _systems) do
    assert step == %{
             "status" => "ok",
             "value" => ConformanceRunner.resolve(expected, trace["ids"])
           }
  end

  defp assert_entry(["host_count", _collection, expected], step, _trace, _systems) do
    assert step == %{"status" => "ok", "value" => expected}
  end

  defp assert_entry(["inspect_schedules", _names, source, _page, expected], step, _trace, systems) do
    want =
      Enum.map(expected, fn [name, recorded_at, next_due] ->
        %{
          "every" => Map.fetch!(systems, name),
          "name" => name,
          "next_due" => next_due,
          "recorded_at" => recorded_at,
          "time_source" => source
        }
      end)

    assert step == %{"status" => "ok", "value" => want}
  end

  defp assert_entry(["due", _names, _now, expected], step, _trace, _systems) do
    assert step == %{"status" => "ok", "value" => expected}
  end

  defp assert_entry(["next_due", _names, expected], step, _trace, _systems) do
    assert step == %{"status" => "ok", "value" => expected}
  end

  defp assert_entry(["run", _name, _now, expected], step, trace, _systems) do
    assert %{"status" => "ok", "value" => ran} = step
    labels = Map.new(trace["ids"], fn {label, eid} -> {eid, label} end)

    actual =
      Enum.map(ran, fn
        [eid, data] -> [labels[eid], data]
        eid -> labels[eid]
      end)

    assert actual == ConformanceRunner.resolve(expected, trace["ids"])
  end

  defp assert_entry(_op, step, _trace, _systems) do
    assert step["status"] == "ok"
  end

  defp assert_sub_items(got, want, trace) do
    ids = trace["ids"]
    lifetimes = trace["lifetimes"]
    assert length(got) == length(want)

    for {g, w} <- Enum.zip(got, want) do
      assert g["id"] == Map.fetch!(ids, w["id"])
      assert g["components"] == ConformanceRunner.resolve(w["components"], ids)

      if Map.has_key?(w, "lifetime") do
        assert g["lifetime"] == Map.fetch!(lifetimes, w["lifetime"])
      end
    end
  end

  defp assert_sub_delta(got, want, trace) do
    ids = trace["ids"]
    lifetimes = trace["lifetimes"]

    assert length(got["left"]) == length(want["left"])

    for {g, w} <- Enum.zip(got["left"], want["left"]) do
      assert g["id"] == Map.fetch!(ids, w["id"])

      if Map.has_key?(w, "lifetime"),
        do: assert(g["lifetime"] == Map.fetch!(lifetimes, w["lifetime"]))
    end

    assert length(got["entered"]) == length(want["entered"])

    for {g, w} <- Enum.zip(got["entered"], want["entered"]) do
      assert g["id"] == Map.fetch!(ids, w["id"])
      assert g["index"] == w["index"]
      assert g["components"] == ConformanceRunner.resolve(w["components"], ids)

      if Map.has_key?(w, "lifetime"),
        do: assert(g["lifetime"] == Map.fetch!(lifetimes, w["lifetime"]))
    end

    assert length(got["moved"]) == length(want["moved"])

    for {g, w} <- Enum.zip(got["moved"], want["moved"]) do
      assert g["id"] == Map.fetch!(ids, w["id"])
      assert g["index"] == w["index"]

      if Map.has_key?(w, "lifetime"),
        do: assert(g["lifetime"] == Map.fetch!(lifetimes, w["lifetime"]))
    end

    assert length(got["updated"]) == length(want["updated"])

    for {g, w} <- Enum.zip(got["updated"], want["updated"]) do
      assert g["id"] == Map.fetch!(ids, w["id"])
      assert g["components"] == ConformanceRunner.resolve(w["components"], ids)

      if Map.has_key?(w, "lifetime"),
        do: assert(g["lifetime"] == Map.fetch!(lifetimes, w["lifetime"]))
    end
  end
end
