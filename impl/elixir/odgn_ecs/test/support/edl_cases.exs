# Runs the shared EDL cases in corpus/edl (corpus/README.md), as
# impl/ts/ecs/src/edl/__test__/corpus.test.ts does, once per backend.
defmodule OdgnEdl.CorpusTest do
  use ExUnit.Case, async: true

  alias OdgnEcs.{Column, Component, Corpus, CorpusBackends}

  @moduletag :tmp_dir

  for backend <- CorpusBackends.names(), {file, label, spec} <- Corpus.suite!("edl") do
    @external_resource file

    describe "#{backend} #{label}" do
      for c <- spec["cases"] do
        test c["name"], %{tmp_dir: dir} do
          Corpus.with_world(unquote(backend), fn world ->
            run_case(world, unquote(Macro.escape(spec)), unquote(Macro.escape(c)), dir)
          end)
        end
      end
    end
  end

  defp run_case(world, spec, c, dir) do
    write_files(dir, spec["files"])
    world = Enum.reduce(spec["components"], world, &elem(OdgnEcs.define(&2, component(&1)), 1))

    run = %{
      dir: dir,
      spec: spec,
      world: world,
      labels: %{},
      applying: Enum.any?(c["steps"], & &1["apply"]),
      preview: Enum.any?(c["steps"], &Map.has_key?(&1, "preflight"))
    }

    Enum.reduce(c["steps"], run, &step/2)
  end

  # A column is optional unless it says otherwise
  defp component(c) do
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
            on_delete: String.to_existing_atom(col["on_delete"] || "restrict")
          }
        end
    }
  end

  defp write_files(_dir, nil), do: :ok

  defp write_files(dir, files) do
    for {name, text} <- files do
      path = Path.join(dir, name)
      File.mkdir_p!(Path.dirname(path))
      File.write!(path, text)
    end
  end

  defp edl_opts(%{dir: dir, spec: spec}) do
    roots = Map.new(spec["roots"] || %{}, fn {root, sub} -> {root, Path.join(dir, sub)} end)
    [path: Path.join(dir, "main.edl"), roots: roots]
  end

  defp step(%{"recorded" => records}, run) do
    for {label, values} <- records do
      :ok = OdgnEdl.Record.replace_edl_values(run.world, eid(run, label), values)
    end

    run
  end

  defp step(%{"play" => ops} = s, run) do
    write_files(run.dir, s["files"])
    Enum.reduce(ops, run, &play/2)
  end

  defp step(s, run) do
    write_files(run.dir, s["files"])

    {run, plan, error, error_info} =
      case s do
        %{"apply" => true} ->
          result = OdgnEcs.Reload.apply(run.session, run.ready)
          want = s["expect"]
          assert Atom.to_string(elem(result, 0)) == want["status"]

          case result do
            {:applied, session, report} ->
              assert session.composition == run.ready.composition
              assert report.hash == run.ready.composition.hash
              if want["ids"], do: assert(report.ids == want["ids"])
              if Map.has_key?(want, "noop"), do: assert(report.noop == want["noop"])

              {%{run | world: session.world, original: session.composition, session: session},
               nil, nil, nil}

            _ ->
              {run, nil, nil, nil}
          end

        %{"preflight" => source} ->
          sources =
            Map.new(s["script_sources"] || %{}, fn {path, text} ->
              {Path.join(run.dir, path), text}
            end)

          session =
            run[:session] ||
              OdgnEcs.Reload.new(run.world,
                composition: run.original,
                build_composition: if(s["build_evidence"], do: run.build),
                script_sources: sources
              )

          {status, result} =
            OdgnEcs.Reload.preflight(session, %{edl: source, options: edl_opts(run)})

          want = s["expect"]
          assert Atom.to_string(status) == want["status"]
          issues = if status == :ready, do: [], else: result

          assert Enum.map(issues, fn d -> [to_string(d.kind), d.name, d.path || []] end) ==
                   want["issues"]

          if want["details"] do
            details =
              Enum.map(issues, fn d ->
                %{
                  "location" => loc(d, run.dir),
                  "related" => Enum.map(d.related, &loc(&1, run.dir)),
                  "history" =>
                    for(
                      a <- get_in(d, [:provenance, :history]) || [],
                      do: [to_string(a.kind), a.name, neutral(a.value) | loc(a.location, run.dir)]
                    ),
                  "values" => neutral(d[:values])
                }
              end)

            assert json_keys(details) == want["details"]
          end

          if want["changes"] do
            changes =
              for row <- result.entities,
                  row.components,
                  into: %{},
                  do: {row.name, neutral(row.changes)}

            assert json_keys(changes) == want["changes"]
          end

          if want["affected_scripts"] do
            assert Enum.map(result.affected_scripts, &Path.relative_to(&1, run.dir)) ==
                     want["affected_scripts"]
          end

          if want["projected"] do
            assert for(
                     row <- result.entities,
                     row.components,
                     into: %{},
                     do: {row.name, neutral(row.components)}
                   ) == want["projected"]
          end

          if want["identities"],
            do:
              assert(
                Enum.map(result.entities, fn r -> [r.name, to_string(r.action), r.eid] end) ==
                  want["identities"]
              )

          run =
            if run.applying && status == :ready,
              do: Map.merge(run, %{session: session, ready: result}),
              else: run

          {run, nil, nil, nil}

        %{"compose" => source} ->
          case OdgnEdl.compose(source, edl_opts(run)) do
            {:ok, result} ->
              for probe <- get_in(s, ["expect", "provenance"]) || [] do
                entity = Enum.find(result.entities, &(&1.name == probe["entity"]))
                component = probe["component"]

                {entry, path} =
                  case probe["property"] do
                    nil -> {entity.component_provenance[component], [component]}
                    property -> {entity.provenance[component][property], [component, property]}
                  end

                assert entry.winner == List.last(entry.history)
                assert neutral(get_in(entity.components, path)) == probe["value"]

                assert Enum.map(entry.history, fn a ->
                         [to_string(a.kind), a.name, neutral(a.value) | loc(a.location, run.dir)]
                       end) == probe["history"]
              end

              {run, nil, nil, nil}

            {:error, e} ->
              if s["expect"]["diagnostics"] do
                diagnostics =
                  Enum.map(e.diagnostics, fn d ->
                    [kind(d)] ++
                      loc(d, run.dir) ++ [d.name, d.path, Enum.map(d.related, &loc(&1, run.dir))]
                  end)

                assert diagnostics == s["expect"]["diagnostics"]
              end

              {run, nil, kind(e), e}
          end

        %{"parse" => source} ->
          case OdgnEdl.read(source, edl_opts(run)) do
            {:ok, definitions, _source} ->
              {Map.put(run, :definitions, Enum.map(definitions, &definition/1)), nil, nil, nil}

            {:error, e} ->
              {run, nil, kind(e), e}
          end

        %{"build" => source} ->
          input = if run.preview, do: OdgnEdl.compose(source, edl_opts(run)), else: {:ok, source}

          with {:ok, original} <- input,
               {:ok, world} <- OdgnEdl.build(run.world, original, edl_opts(run)) do
            {Map.merge(run, %{world: world, original: original, build: original}), nil, nil, nil}
          else
            {:error, e} -> {run, nil, kind(e), e}
          end

        %{"migrate" => source} ->
          pruned = :ets.new(:pruned, [:duplicate_bag, :private])

          opts =
            edl_opts(run) ++
              [dry_run: s["dry_run"] == true] ++
              if(s["prune"],
                do: [prune: fn eid -> :ets.insert(pruned, {:eid, eid}) end],
                else: []
              )

          {run, plan, error, error_info} =
            with {:ok, input} <-
                   if(run.preview, do: OdgnEdl.compose(source, opts), else: {:ok, source}),
                 {:ok, world, plan} <- OdgnEdl.migrate(run.world, input, opts) do
              run = if run.preview && !s["dry_run"], do: Map.put(run, :original, input), else: run
              {%{run | world: world}, plan, nil, nil}
            else
              {:error, e} -> {run, nil, kind(e), e}
            end

          pruned_eids = for {:eid, eid} <- :ets.tab2list(pruned), do: eid
          :ets.delete(pruned)
          {Map.put(run, :pruned_eids, pruned_eids), plan, error, error_info}
      end

    want = s["expect"] || %{}
    assert error == want["error"]

    if want["file"] != nil,
      do: assert(Path.relative_to(error_info.source, run.dir) == want["file"])

    if want["line"] != nil, do: assert(error_info.line == want["line"])
    if want["column"] != nil, do: assert(error_info.column == want["column"])
    if want["definitions"], do: assert(run[:definitions] == want["definitions"])

    if want["components"] do
      defined =
        run.world
        |> OdgnEcs.definitions()
        |> Map.keys()
        |> List.delete("edl_definition")
        |> Enum.sort()

      assert defined == want["components"]
    end

    if want["plan"], do: assert(normalise(plan) == expected_plan(want["plan"]))

    if want["world"] do
      {ids, state} = read(run)
      assert state == resolve(want["world"], ids)
    end

    if want["edl_values"] do
      {ids, _state} = read(run)

      actual =
        Map.new(want["edl_values"], fn {label, _} ->
          {label, OdgnEdl.Record.edl_value_maps(run.world, Map.fetch!(ids, label))}
        end)

      assert actual == resolve(want["edl_values"], ids)
    end

    if want["names"], do: assert(OdgnEdl.definition_names(run.world) == want["names"])
    if want["pruned_eids"], do: assert(run[:pruned_eids] == want["pruned_eids"])

    if want["lineage"] do
      {ids, _state} = read(run)

      actual =
        Map.new(want["lineage"], fn {label, _} ->
          {label, OdgnEdl.entity_lineage(run.world, Map.fetch!(ids, label))}
        end)

      assert actual == want["lineage"]
    end

    if want["scripts"] do
      prefix = run.dir <> "/"
      rel = fn src -> String.replace_prefix(src, prefix, "") end

      actual =
        Enum.map(OdgnEdl.script_owners(run.world), fn
          %{kind: :atom, name: name, src: src} -> %{"atom" => name, "src" => rel.(src)}
          %{kind: :entity, eid: eid, src: src} -> %{"entity" => eid, "src" => rel.(src)}
        end)

      assert actual == want["scripts"]
    end

    run
  end

  defp json_keys(data), do: data |> JSON.encode!() |> JSON.decode!()

  defp loc(pos, dir), do: [Path.relative_to(pos.source, dir), pos.line, pos.column]

  defp definition(%OdgnEdl.Override{} = o),
    do: %{"override" => o.name, "components" => neutral(o.components)}

  # A definition as parse cases state it
  defp definition(%OdgnEdl.ComponentDef{name: name, columns: columns}),
    do: %{
      "def" => name,
      "columns" => for(c <- columns, do: %{"name" => c.name, "type" => to_string(c.type)})
    }

  defp definition(%OdgnEdl.Atom{} = a),
    do: %{"atom" => a.name, "extends" => a.extends, "components" => neutral(a.components)}

  defp definition(%OdgnEdl.Entity{} = e) do
    base = %{"entity" => e.name, "extends" => e.extends, "components" => neutral(e.components)}
    if e.was, do: Map.put(base, "was", e.was), else: base
  end

  # A value as parse cases state it: a Reference as %{"reference" => text}
  defp neutral(%OdgnEdl.Ref{name: name, path: path}),
    do: %{"reference" => "$" <> name <> Enum.map_join(path, &("." <> to_string(&1)))}

  defp neutral(%{} = m), do: Map.new(m, fn {k, v} -> {k, neutral(v)} end)
  defp neutral(list) when is_list(list), do: Enum.map(list, &neutral/1)
  defp neutral(v), do: v

  # An error's kind as corpus/README.md names it
  defp kind(%OdgnEdl.Error{kind: :ecs}), do: "store"
  defp kind(%OdgnEdl.Error{kind: kind}), do: Atom.to_string(kind)

  defp play(["import", label, eid], run) do
    :ok = OdgnEcs.restore_entity(run.world, eid)
    %{run | labels: Map.put(run.labels, label, eid)}
  end

  defp play(["create", label], run) do
    {:ok, eid} = OdgnEcs.create(run.world)
    %{run | labels: Map.put(run.labels, label, eid)}
  end

  defp play(["put", label, component, data], run) do
    :ok = OdgnEcs.put(run.world, eid(run, label), component, data)
    run
  end

  defp play(["remove", label, component], run) do
    :ok = OdgnEcs.remove(run.world, eid(run, label), component)
    run
  end

  defp play(["delete", label], run) do
    :ok = OdgnEcs.delete(run.world, eid(run, label))
    run
  end

  defp eid(run, label),
    do: Map.get(run.labels, label) || elem(read(run), 0)[label] || raise("No entity #{label}")

  # Every entity, labelled by its Definition name, the label play gave it,
  # or `#eid`, with its components less the Definition name
  defp read(run) do
    played = Map.new(run.labels, fn {label, eid} -> {eid, label} end)

    for eid <- OdgnEcs.entities(run.world), reduce: {%{}, %{}} do
      {ids, state} ->
        {definition, data} = Map.pop(OdgnEcs.components(run.world, eid), "edl_definition")
        label = (definition && definition["name"]) || played[eid] || "##{eid}"
        {Map.put(ids, label, eid), Map.put(state, label, data)}
    end
  end

  # {"$ref": label} anywhere becomes that entity's id
  defp resolve(%{"$ref" => label}, ids), do: Map.get(ids, label, "<no entity #{label}>")
  defp resolve(%{} = m, ids), do: Map.new(m, fn {k, v} -> {k, resolve(v, ids)} end)
  defp resolve(list, ids) when is_list(list), do: Enum.map(list, &resolve(&1, ids))
  defp resolve(v, _ids), do: v

  # A plan as cases state it: names, not ids, and every list sorted
  defp normalise(%OdgnEdl.Plan{} = p) do
    %{
      "atoms" => Map.new(p.atoms, fn {k, v} -> {Atom.to_string(k), Enum.sort(v)} end),
      "created" => Enum.sort(p.created),
      "gone" => p.gone |> Enum.map(& &1.name) |> Enum.sort(),
      "kept" =>
        p.kept
        |> Enum.map(&%{"name" => &1.name, "components" => Enum.sort(&1.components)})
        |> Enum.sort_by(& &1["name"]),
      "missing" => p.missing |> Enum.map(& &1.name) |> Enum.sort(),
      "pruned" => p.pruned,
      "renamed" =>
        p.renamed |> Enum.map(&%{"from" => &1.from, "to" => &1.to}) |> Enum.sort_by(& &1["from"]),
      "updated" =>
        p.updated
        |> Enum.map(fn u ->
          %{
            "name" => u.name,
            "added" => Enum.sort(u.added),
            "changed" => Enum.sort(u.changed),
            "removed" => Enum.sort(u.removed)
          }
          |> then(fn m ->
            if u.lineage,
              do: Map.put(m, "lineage", %{"from" => u.lineage.from, "to" => u.lineage.to}),
              else: m
          end)
        end)
        |> Enum.sort_by(& &1["name"])
    }
  end

  # An expected plan, its left-out keys empty
  defp expected_plan(p) do
    atoms = Map.merge(%{"added" => [], "changed" => [], "removed" => []}, p["atoms"] || %{})

    %{
      "atoms" => Map.new(atoms, fn {k, v} -> {k, Enum.sort(v)} end),
      "created" => Enum.sort(p["created"] || []),
      "gone" => Enum.sort(p["gone"] || []),
      "kept" =>
        (p["kept"] || [])
        |> Enum.map(&Map.update!(&1, "components", fn cs -> Enum.sort(cs) end))
        |> Enum.sort_by(& &1["name"]),
      "missing" => Enum.sort(p["missing"] || []),
      "pruned" => p["pruned"] || false,
      "renamed" => Enum.sort_by(p["renamed"] || [], & &1["from"]),
      "updated" =>
        (p["updated"] || [])
        |> Enum.map(fn u ->
          Map.new(u, fn {k, v} -> {k, if(is_list(v), do: Enum.sort(v), else: v)} end)
        end)
        |> Enum.sort_by(& &1["name"])
    }
  end
end
