# Runs the shared, language-neutral cases in corpus/ (corpus/README.md), as
# impl/ts/ecs/src/store/__test__/conformance.test.ts does, once per backend.
defmodule OdgnEcs.ConformanceTest do
  use ExUnit.Case, async: true

  alias OdgnEcs.{Column, Component, Corpus, CorpusBackends, System}

  # The suites whose cases are store ops, checked against a change set
  @op_suites ~w(changes references definitions values host inspection)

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

  # Runs the case's ops against the spec's Systems, each of whose `run`
  # returns its entities
  defp run_systems(world, spec, c) do
    {world, ids} = build(world, spec)

    systems =
      Map.new(spec["systems"], fn s ->
        {s["name"],
         %System{
           name: s["name"],
           every: s["every"],
           query: s["query"] |> resolve(ids) |> options(ids),
           select: s["select"],
           run: fn entities, _ -> entities end
         }}
      end)

    named = fn names -> Enum.map(names, &Map.fetch!(systems, &1)) end

    # Ops may define components and create entities, so each System op uses
    # the World and labels as they are now
    Enum.reduce(c["ops"], {world, ids}, fn
      ["inspect_schedules", names, source, page, expected], {world, ids} = acc ->
        time_source = String.to_existing_atom(source)

        {:ok, entries} =
          OdgnEcs.Inspect.schedules(world, named.(names), time_source, options(page, ids))

        assert entries ==
                 Enum.map(expected, fn [name, recorded_at, next_due] ->
                   %{
                     name: name,
                     every: systems[name].every,
                     time_source: time_source,
                     recorded_at: recorded_at,
                     next_due: next_due
                   }
                 end)

        acc

      ["arm", names, now], {world, _} = acc ->
        :ok = System.arm(world, named.(names), now)
        acc

      ["due", names, now, expected], {world, _} = acc ->
        assert Enum.map(System.due(world, named.(names), now), & &1.name) == expected
        acc

      ["next_due", names, expected], {world, _} = acc ->
        assert System.next_due(world, named.(names)) == expected
        acc

      ["run", name, now, expected], {world, ids} = acc ->
        labels = Map.new(ids, fn {label, eid} -> {eid, label} end)

        ran =
          for e <- System.run(world, Map.fetch!(systems, name), now, nil) do
            case e do
              {eid, data} -> [labels[eid], data]
              eid -> labels[eid]
            end
          end

        assert ran == expected
        acc

      op, acc ->
        op(op, acc)
    end)
  end

  # Builds the World, takes its change set, runs the case's ops, and takes
  # the change set again
  defp run_ops(world, spec, c) do
    {world, ids} = build(world, spec)
    OdgnEcs.take_changes(world)
    {world, ids} = Enum.reduce(c["ops"], {world, ids}, &op/2)

    if expect = c["expect"] do
      assert changes(world) == expected_changes(expect, ids)
    end
  end

  defp changes(world) do
    for {eid, name, kind, data} <- OdgnEcs.take_changes(world),
        do: [eid, name, Atom.to_string(kind), data]
  end

  defp expected_changes(expect, ids) do
    for [label, name, kind, data] <- expect,
        do: [Map.fetch!(ids, label), name, kind, resolve(data, ids)]
  end

  # One store op (corpus/README.md, "Store-op cases"), on `{world, ids}`
  defp op(["import", label, eid], {world, ids}) do
    :ok = OdgnEcs.restore_entity(world, eid)
    {world, Map.put(ids, label, eid)}
  end

  defp op(["eid", label, expected], {_, ids} = acc) do
    assert Map.fetch!(ids, label) == expected
    acc
  end

  defp op(["create", label], {world, ids}) do
    {:ok, eid} = OdgnEcs.create(world)
    {world, Map.put(ids, label, eid)}
  end

  defp op(["define", spec], {world, ids}) do
    {:ok, world} = OdgnEcs.define(world, component(spec))
    {world, ids}
  end

  # `["fails", kind, op]`: the op returns an error of that kind
  defp op(["fails", kind, inner], {world, ids} = acc) do
    assert {:error, %OdgnEcs.Error{kind: actual}} = apply_op(world, inner, ids)
    assert Atom.to_string(actual) == kind
    acc
  end

  defp op(["inspect_lifetime", label, name], {world, ids}) do
    id = Map.fetch!(ids, label)
    {:ok, %{id: ^id, lifetime: token}} = OdgnEcs.Inspect.entity(world, id)
    assert {:ok, [%{id: ^id, lifetime: ^token}]} = OdgnEcs.Inspect.entities(world, eids: [id])

    for {{:lifetime, seen}, previous} <- ids do
      assert seen == name == (previous == token)
    end

    {world, Map.put(ids, {:lifetime, name}, token)}
  end

  defp op(["inspect_entity", label, expected], {world, ids} = acc) do
    {:ok, entity} = OdgnEcs.Inspect.entity(world, Map.fetch!(ids, label))
    assert (entity && entity.components) == resolve(expected, ids)
    acc
  end

  defp op(["inspect_definitions", query, expected], {world, ids} = acc) do
    {:ok, defs} = OdgnEcs.Inspect.definitions(world, options(query, ids))
    assert Enum.map(defs, & &1.name) == expected
    acc
  end

  defp op(["inspect_entities", query, expected], {world, ids} = acc) do
    {:ok, entities} = OdgnEcs.Inspect.entities(world, query |> resolve(ids) |> options(ids))
    assert Enum.map(entities, & &1.id) == Enum.map(expected, &Map.fetch!(ids, &1))
    acc
  end

  defp op(["inspect_references", label, direction, page, expected], {world, ids} = acc) do
    id = Map.fetch!(ids, label)

    {:ok, refs} =
      OdgnEcs.Inspect.references(
        world,
        id,
        String.to_existing_atom(direction),
        options(page, ids)
      )

    endpoint = fn label ->
      eid = Map.fetch!(ids, label)
      {:ok, %{id: ^eid, lifetime: token}} = OdgnEcs.Inspect.entity(world, eid)
      %{id: eid, lifetime: token}
    end

    assert refs ==
             Enum.map(expected, fn [holder, component, property, action, target] ->
               %{
                 component: component,
                 holder: endpoint.(holder),
                 property: property,
                 on_delete: String.to_existing_atom(action),
                 target: endpoint.(target)
               }
             end)

    acc
  end

  defp op(["inspect_changes", page, expected], {world, ids} = acc) do
    {:ok, entries} = OdgnEcs.Inspect.changes(world, options(page, ids))

    assert entries ==
             Enum.map(expected, fn [label, component, kind, data, lifetime] ->
               %{
                 id: Map.fetch!(ids, label),
                 component: component,
                 kind: String.to_existing_atom(kind),
                 data: resolve(data, ids),
                 lifetime: Map.fetch!(ids, {:lifetime, lifetime})
               }
             end)

    acc
  end

  defp op(["start_recording", name, opts], {world, ids}) do
    {:ok, handle} = OdgnEcs.Inspect.start_recording(world, recording_opts(opts))
    {world, Map.put(ids, {:recording, name}, handle)}
  end

  defp op(["detach", name], {_, ids} = acc) do
    :ok = OdgnEcs.Recording.detach(Map.fetch!(ids, {:recording, name}))
    acc
  end

  defp op(["execution_log", name, cursor, expected], {_, ids} = acc) do
    handle = Map.fetch!(ids, {:recording, name})
    %{status: :active, records: records} = OdgnEcs.Recording.read(handle, after: cursor)

    rows =
      for record <- records do
        case record do
          %{type: :system, time_source: :caller, context: nil} ->
            matches =
              if record[:matches] do
                for match <- record.matches do
                  {label, _} = Enum.find(ids, fn {_label, id} -> id == match.id end)
                  assert match.lifetime == Map.fetch!(ids, {:lifetime, label})
                  label
                end
              end

            [
              record.sequence,
              :system,
              record[:name],
              record.at,
              record.transactional,
              record.matched,
              matches,
              record.omitted
            ]

          %{type: :outcome} ->
            assert is_float(record.duration_ms) and record.duration_ms >= 0
            [record.sequence, :outcome, record.execution, record.outcome]

          %{type: :transaction} ->
            [record.sequence, :transaction, record.execution, record.outcome, record.commit]

          %{type: :change} ->
            [record.sequence, :change, record.component, record.commit]
        end
      end

    assert rows |> JSON.encode!() |> JSON.decode!() == expected
    acc
  end

  defp op(["recording", name, opts, expected], {_, ids} = acc) do
    handle = Map.fetch!(ids, {:recording, name})
    page = OdgnEcs.Recording.read(handle, recording_opts(opts))

    expected =
      update_in(expected["records"], fn records ->
        Enum.map(records, fn row ->
          row =
            row
            |> resolve(ids)
            |> Map.put("type", "change")
            |> Map.update!("id", &Map.fetch!(ids, &1))
            |> Map.update!("lifetime", &Map.fetch!(ids, {:lifetime, &1}))

          if row["previous"] do
            update_in(row["previous"]["lifetime"], &Map.fetch!(ids, {:lifetime, &1}))
          else
            row
          end
        end)
      end)

    assert page |> JSON.encode!() |> JSON.decode!() ==
             Map.put(expected, "error", nil)

    acc
  end

  defp op(["inspect_busy", label], {world, ids} = acc) do
    assert {:error, :busy} = OdgnEcs.Inspect.start_recording(world, max_records: 0)
    assert {:error, :busy} = OdgnEcs.Inspect.changes(world, offset: -1)
    assert {:error, :busy} = OdgnEcs.Inspect.clocks(world)
    assert {:error, :busy} = OdgnEcs.Inspect.schedules(world, [], :caller, limit: -1)
    id = Map.fetch!(ids, label)
    assert {:error, :busy} = OdgnEcs.Inspect.references(world, id, :incoming)
    assert {:error, :busy} = OdgnEcs.Inspect.references(world, id, :outgoing, limit: -1)
    assert {:error, :busy} = OdgnEcs.Inspect.entity(world, id)
    assert {:error, :busy} = OdgnEcs.Inspect.entities(world)
    assert {:error, :busy} = OdgnEcs.Inspect.definitions(world)
    assert {:error, :busy} = OdgnEcs.Inspect.definitions(world, limit: -1)
    assert {:error, :busy} = OdgnEcs.Inspect.entities(world, offset: -1)
    acc
  end

  defp op(["get", l, name, expected], {world, ids} = acc) do
    assert OdgnEcs.get(world, ids[l], name) == resolve(expected, ids)
    acc
  end

  defp op(["exists", l, expected], {world, ids} = acc) do
    assert OdgnEcs.exists?(world, ids[l]) == expected
    acc
  end

  defp op(["discard_changes"], {world, _} = acc) do
    :ok = OdgnEcs.discard_changes(world)
    acc
  end

  # `["changes", expect]`: takes the change set now, which starts the next
  defp op(["changes", expect], {world, ids} = acc) do
    assert changes(world) == expected_changes(expect, ids)
    acc
  end

  defp op(["entities", labels], {world, ids} = acc) do
    assert OdgnEcs.entities(world) == Enum.map(labels, &Map.fetch!(ids, &1))
    acc
  end

  defp op(["host_collections", expected], {world, _ids} = acc) do
    actual = Map.new(OdgnEcs.host_collections(world), fn {k, v} -> {k, Atom.to_string(v)} end)
    assert actual == expected
    acc
  end

  defp op(["host_get", collection, key, "missing"], {world, _ids} = acc) do
    assert OdgnEcs.host_get(world, collection, key) == :not_found
    acc
  end

  defp op(["host_get", collection, key, %{"value" => expected}], {world, ids} = acc) do
    assert OdgnEcs.host_get(world, collection, key) == {:ok, resolve(expected, ids)}
    acc
  end

  defp op(["host_scan", collection, opts, expected], {world, ids} = acc) do
    {:ok, rows} = OdgnEcs.host_scan(world, collection, host_scan_opts(opts))
    assert Enum.map(rows, fn {k, v} -> [k, v] end) == resolve(expected, ids)
    acc
  end

  defp op(["host_count", collection, expected], {world, _ids} = acc) do
    assert OdgnEcs.host_count(world, collection) == {:ok, expected}
    acc
  end

  defp op(op, {world, ids} = acc) do
    :ok = apply_op(world, op, ids)
    acc
  end

  defp apply_op(world, op, ids) do
    case op do
      ["create", _label] ->
        OdgnEcs.create(world)

      ["advance_entity_id_floor", min_id] ->
        OdgnEcs.Store.advance_entity_id_floor(world, min_id)

      ["define", spec] ->
        with {:ok, _} <- OdgnEcs.define(world, component(spec)), do: :ok

      ["host_define", name, key_type] ->
        OdgnEcs.define_collection(world, name, known_atom(key_type))

      ["host_put", collection, key, value] ->
        OdgnEcs.host_put(world, collection, key, resolve(value, ids))

      ["host_delete", collection, key] ->
        OdgnEcs.host_delete(world, collection, key)

      ["host_get", collection, key] ->
        OdgnEcs.host_get(world, collection, key)

      ["host_scan", collection, opts] ->
        OdgnEcs.host_scan(world, collection, host_scan_opts(opts))

      ["host_count", collection] ->
        OdgnEcs.host_count(world, collection)

      ["put", l, name, data] ->
        OdgnEcs.put(world, ids[l], name, resolve(data, ids))

      ["put_many", name, rows] ->
        OdgnEcs.put_many(world, name, for([l, data] <- rows, do: {ids[l], resolve(data, ids)}))

      ["remove", l, name] ->
        OdgnEcs.remove(world, ids[l], name)

      ["delete", l] ->
        OdgnEcs.delete(world, ids[l])

      ["begin"] ->
        OdgnEcs.begin(world)

      ["commit"] ->
        OdgnEcs.commit(world)

      ["rollback"] ->
        OdgnEcs.rollback(world)

      ["savepoint", n] ->
        OdgnEcs.savepoint(world, n)

      ["release", n] ->
        OdgnEcs.release(world, n)

      ["rollback_to", n] ->
        OdgnEcs.rollback_to(world, n)
    end
  end

  defp run_case(world, spec, c) do
    {world, ids} = build(world, spec)
    query = c["query"] |> resolve(ids) |> options(ids)

    actual =
      case c["select"] do
        nil ->
          OdgnEcs.query(world, query)

        names ->
          for {eid, data} <- OdgnEcs.select(world, names, query), do: [eid, data]
      end

    assert actual == expected(c, ids)
  end

  defp build(world, spec) do
    world =
      Enum.reduce(spec["components"], world, fn c, w ->
        {:ok, w} = OdgnEcs.define(w, component(c))
        w
      end)

    ids =
      Enum.reduce(spec["entities"], %{}, fn e, ids ->
        {:ok, eid} = OdgnEcs.create(world)
        Map.put(ids, e["id"], eid)
      end)

    for e <- spec["entities"], {name, data} <- e["components"] || %{} do
      :ok = OdgnEcs.put(world, ids[e["id"]], name, resolve(data, ids))
    end

    {world, ids}
  end

  defp component(%{"name" => name, "columns" => columns}) do
    %Component{
      name: name,
      columns:
        for col <- columns do
          %Column{
            name: col["name"],
            type: known_atom(col["type"]),
            optional: Map.get(col, "optional", true),
            unique: Map.get(col, "unique", false),
            default: col["default"],
            index: Map.get(col, "index", false),
            case_insensitive: Map.get(col, "case_insensitive", false),
            on_delete: known_atom(Map.get(col, "on_delete", "restrict"))
          }
        end
    }
  end

  # A name the store knows becomes its atom. Any other stays a string, so the
  # store refuses it as it would any bad definition.
  defp known_atom(name) when is_binary(name) do
    String.to_existing_atom(name)
  rescue
    ArgumentError -> name
  end

  defp known_atom(other), do: other

  defp host_scan_opts(opts) when is_map(opts) do
    Enum.map(opts, fn
      {"from", v} -> {:from, v}
      {"to", v} -> {:to, v}
      {"limit", v} -> {:limit, v}
      {"order", v} -> {:order, known_atom(v)}
    end)
  end

  # `{"$ref": label}` anywhere becomes that entity's id
  defp resolve(%{"$ref" => label}, ids), do: Map.fetch!(ids, label)
  defp resolve(map, ids) when is_map(map), do: Map.new(map, fn {k, v} -> {k, resolve(v, ids)} end)
  defp resolve(list, ids) when is_list(list), do: Enum.map(list, &resolve(&1, ids))
  defp resolve(v, _ids), do: v

  defp recording_opts(opts),
    do: Enum.map(opts, fn {key, value} -> {String.to_existing_atom(key), value} end)

  defp options(query, ids) do
    Enum.flat_map(query, fn
      {"with", names} -> [with: names]
      {"where", conds} -> [where: Enum.map(conds, &condition/1)]
      {"eids", labels} -> [eids: Enum.map(labels, &Map.get(ids, &1, &1))]
      {"order_by", orders} -> [order_by: Enum.map(orders, &order/1)]
      {"limit", n} -> [limit: n]
      {"offset", n} -> [offset: n]
    end)
  end

  defp condition([c, p, v]), do: {c, p, v}
  defp condition([c, p, op, v]), do: {c, p, String.to_existing_atom(op), v}

  defp order([c, p]), do: {c, p}
  defp order([c, p, dir]), do: {c, p, String.to_existing_atom(dir)}

  # `expect` names entities by label
  defp expected(%{"select" => _, "expect" => rows}, ids),
    do: for([label, data] <- rows, do: [Map.fetch!(ids, label), resolve(data, ids)])

  defp expected(%{"expect" => labels}, ids), do: Enum.map(labels, &Map.fetch!(ids, &1))
end
