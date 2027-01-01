# Trace-returning interpreter for Store corpus cases (corpus/README.md).
# Used by the Elixir corpus test suites (conformance_cases.exs) and by
# cross-language conformance workers (tools/conformance/).
defmodule OdgnEcs.ConformanceRunner do
  @moduledoc false

  alias OdgnEcs.{Column, Component, Error, System}

  def run_store_case(world, spec, test_case) do
    ctx = build(world, spec)
    OdgnEcs.take_changes(ctx.world)
    {entries, ctx} = run_ops(test_case["ops"] || [], ctx)
    committed = snapshot_committed(ctx.world)

    %{
      "committed" => committed,
      "entries" => entries,
      "ids" => ctx.ids,
      "lifetimes" => ctx.lifetimes
    }
  end

  def run_system_case(world, spec, test_case) do
    ctx = build(world, spec)

    systems =
      Map.new(spec["systems"] || [], fn s ->
        {s["name"],
         %System{
           name: s["name"],
           every: s["every"],
           query: s["query"] |> resolve(ctx.ids) |> options(ctx.ids),
           select: s["select"],
           run: fn entities, _ -> entities end
         }}
      end)

    ctx = %{ctx | systems: systems}
    {entries, ctx} = run_ops(test_case["ops"] || [], ctx)
    committed = snapshot_committed(ctx.world)

    %{
      "committed" => committed,
      "entries" => entries,
      "ids" => ctx.ids,
      "lifetimes" => ctx.lifetimes
    }
  end

  def build(world, spec) do
    world =
      Enum.reduce(spec["components"] || [], world, fn c, w ->
        {:ok, w} = OdgnEcs.define(w, component(c))
        w
      end)

    ids =
      Enum.reduce(spec["entities"] || [], %{}, fn e, ids ->
        {:ok, eid} = OdgnEcs.create(world)
        Map.put(ids, e["id"], eid)
      end)

    for e <- spec["entities"] || [], {name, data} <- e["components"] || %{} do
      :ok = OdgnEcs.put(world, ids[e["id"]], name, resolve(data, ids))
    end

    %{
      world: world,
      ids: ids,
      lifetimes: %{},
      recordings: %{},
      subscriptions: %{},
      systems: %{}
    }
  end

  defp run_ops(ops, ctx) do
    {rev_steps, ctx} =
      Enum.reduce(ops, {[], ctx}, fn op, {acc, ctx} ->
        {step, ctx} = exec_op(op, ctx)
        {[step | acc], ctx}
      end)

    {Enum.reverse(rev_steps), ctx}
  end

  defp exec_op(["fails", _expected_kind, inner], ctx), do: exec_op(inner, ctx)

  defp exec_op(op, ctx) do
    do_op(op, ctx)
  rescue
    e in Error ->
      {err(e.kind), ctx}

    ArgumentError ->
      {err("argument_error"), ctx}
  end

  # Must match the Errors table in spec/store.md#errors and `SHARED_ERROR_CODES`
  # in impl/ts/ecs/src/__test__/support/conformance-runner.ts. Includes `busy`
  # and `argument_error` because `err/1` normalises every error tuple here.
  @shared_error_codes MapSet.new(~w(
    authority_required
    constraint
    dangling_reference
    incompatible_change
    invalid_component
    invalid_format
    invalid_transaction
    invalid_value
    lossy_transfer
    missing_value
    newer_format
    referenced
    reserved_column
    unavailable_backend
    uncommitted_transaction
    unknown_collection
    unknown_component
    unknown_entity
    unknown_property
    busy
    argument_error
  ))

  defp ok(value), do: %{"status" => "ok", "value" => value}

  defp err(kind) when is_atom(kind), do: err(Atom.to_string(kind))

  defp err(kind) when is_binary(kind) do
    code = if MapSet.member?(@shared_error_codes, kind), do: kind, else: "other"
    %{"status" => "error", "error" => code}
  end

  defp do_op(["import", label, eid], ctx) do
    :ok = OdgnEcs.restore_entity(ctx.world, eid)
    {ok(eid), %{ctx | ids: Map.put(ctx.ids, label, eid)}}
  end

  defp do_op(["advance_entity_id_floor", min_id], ctx) do
    case OdgnEcs.Store.advance_entity_id_floor(ctx.world, min_id) do
      :ok -> {ok(nil), ctx}
      {:error, %Error{kind: kind}} -> {err(kind), ctx}
    end
  end

  defp do_op(["eid", label | _], ctx) do
    {ok(resolve_eid(label, ctx.ids)), ctx}
  end

  defp do_op(["create", label], ctx) do
    case OdgnEcs.create(ctx.world) do
      {:ok, eid} -> {ok(eid), %{ctx | ids: Map.put(ctx.ids, label, eid)}}
      {:error, %Error{kind: kind}} -> {err(kind), ctx}
    end
  end

  defp do_op(["define", spec], ctx) do
    case OdgnEcs.define(ctx.world, component(spec)) do
      {:ok, world} -> {ok(nil), %{ctx | world: world}}
      {:error, %Error{kind: kind}} -> {err(kind), ctx}
    end
  end

  defp do_op(["put", label, name, data], ctx) do
    case OdgnEcs.put(ctx.world, resolve_eid(label, ctx.ids), name, resolve(data, ctx.ids)) do
      :ok -> {ok(nil), ctx}
      {:error, %Error{kind: kind}} -> {err(kind), ctx}
    end
  end

  defp do_op(["put_many", name, rows], ctx) do
    mapped = for [label, data] <- rows, do: {resolve_eid(label, ctx.ids), resolve(data, ctx.ids)}

    case OdgnEcs.put_many(ctx.world, name, mapped) do
      :ok -> {ok(nil), ctx}
      {:error, %Error{kind: kind}} -> {err(kind), ctx}
    end
  end

  defp do_op(["remove", label, name], ctx) do
    case OdgnEcs.remove(ctx.world, resolve_eid(label, ctx.ids), name) do
      :ok -> {ok(nil), ctx}
      {:error, %Error{kind: kind}} -> {err(kind), ctx}
    end
  end

  defp do_op(["delete", label], ctx) do
    case OdgnEcs.delete(ctx.world, resolve_eid(label, ctx.ids)) do
      :ok -> {ok(nil), ctx}
      {:error, %Error{kind: kind}} -> {err(kind), ctx}
    end
  end

  defp do_op(["get", label, name | _], ctx) do
    {ok(OdgnEcs.get(ctx.world, resolve_eid(label, ctx.ids), name)), ctx}
  end

  defp do_op(["exists", label | _], ctx) do
    {ok(OdgnEcs.exists?(ctx.world, resolve_eid(label, ctx.ids))), ctx}
  end

  defp do_op(["entities" | _], ctx) do
    {ok(OdgnEcs.entities(ctx.world)), ctx}
  end

  defp do_op(["query", query_spec | _], ctx) do
    resolved = resolve(query_spec, ctx.ids)
    opts = options(Map.delete(resolved, "select"), ctx.ids)

    value =
      case Map.get(resolved, "select") do
        nil ->
          OdgnEcs.query(ctx.world, opts)

        names ->
          for {eid, data} <- OdgnEcs.select(ctx.world, names, opts), do: [eid, data]
      end

    {ok(value), ctx}
  end

  defp do_op(["discard_changes"], ctx) do
    :ok = OdgnEcs.discard_changes(ctx.world)
    {ok(nil), ctx}
  end

  defp do_op(["changes" | _], ctx) do
    {ok(take_changes_list(ctx.world)), ctx}
  end

  defp do_op(["begin"], ctx) do
    case OdgnEcs.begin(ctx.world) do
      :ok -> {ok(nil), ctx}
      {:error, %Error{kind: kind}} -> {err(kind), ctx}
    end
  end

  defp do_op(["commit"], ctx) do
    case OdgnEcs.commit(ctx.world) do
      :ok -> {ok(nil), ctx}
      {:error, %Error{kind: kind}} -> {err(kind), ctx}
    end
  end

  defp do_op(["rollback"], ctx) do
    case OdgnEcs.rollback(ctx.world) do
      :ok -> {ok(nil), ctx}
      {:error, %Error{kind: kind}} -> {err(kind), ctx}
    end
  end

  defp do_op(["savepoint", name], ctx) do
    case OdgnEcs.savepoint(ctx.world, name) do
      :ok -> {ok(nil), ctx}
      {:error, %Error{kind: kind}} -> {err(kind), ctx}
    end
  end

  defp do_op(["release", name], ctx) do
    case OdgnEcs.release(ctx.world, name) do
      :ok -> {ok(nil), ctx}
      {:error, %Error{kind: kind}} -> {err(kind), ctx}
    end
  end

  defp do_op(["rollback_to", name], ctx) do
    case OdgnEcs.rollback_to(ctx.world, name) do
      :ok -> {ok(nil), ctx}
      {:error, %Error{kind: kind}} -> {err(kind), ctx}
    end
  end

  defp do_op(["host_define", name, key_type], ctx) do
    case OdgnEcs.define_collection(ctx.world, name, known_atom(key_type)) do
      :ok -> {ok(nil), ctx}
      {:error, %Error{kind: kind}} -> {err(kind), ctx}
    end
  end

  defp do_op(["host_collections" | _], ctx) do
    actual =
      Map.new(OdgnEcs.host_collections(ctx.world), fn {k, v} -> {k, Atom.to_string(v)} end)

    {ok(actual), ctx}
  end

  defp do_op(["host_put", collection, key, value], ctx) do
    case OdgnEcs.host_put(ctx.world, collection, key, resolve(value, ctx.ids)) do
      :ok -> {ok(nil), ctx}
      {:error, %Error{kind: kind}} -> {err(kind), ctx}
    end
  end

  defp do_op(["host_delete", collection, key], ctx) do
    case OdgnEcs.host_delete(ctx.world, collection, key) do
      :ok -> {ok(nil), ctx}
      {:error, %Error{kind: kind}} -> {err(kind), ctx}
    end
  end

  defp do_op(["host_get", collection, key | _], ctx) do
    case OdgnEcs.host_get(ctx.world, collection, key) do
      :not_found -> {ok("missing"), ctx}
      {:ok, value} -> {ok(%{"value" => value}), ctx}
      {:error, %Error{kind: kind}} -> {err(kind), ctx}
    end
  end

  defp do_op(["host_scan", collection, opts | _], ctx) do
    case OdgnEcs.host_scan(ctx.world, collection, host_scan_opts(opts)) do
      {:ok, rows} -> {ok(Enum.map(rows, fn {k, v} -> [k, v] end)), ctx}
      {:error, %Error{kind: kind}} -> {err(kind), ctx}
    end
  end

  defp do_op(["host_count", collection | _], ctx) do
    case OdgnEcs.host_count(ctx.world, collection) do
      {:ok, count} -> {ok(count), ctx}
      {:error, %Error{kind: kind}} -> {err(kind), ctx}
    end
  end

  defp do_op(["inspect_lifetime", label, name], ctx) do
    target = resolve_eid(label, ctx.ids)

    case OdgnEcs.Inspect.entity(ctx.world, target) do
      {:ok, nil} ->
        {ok(nil), ctx}

      {:ok, %{id: id, lifetime: token}} ->
        same_as_query =
          case OdgnEcs.Inspect.entities(ctx.world, eids: [target]) do
            {:ok, [%{id: ^id, lifetime: ^token}]} -> true
            _ -> false
          end

        unique_for_name =
          Enum.all?(ctx.lifetimes, fn {seen, previous} ->
            seen == name or previous != token
          end)

        {matches_name, lifetimes} =
          case Map.fetch(ctx.lifetimes, name) do
            {:ok, previous} -> {previous == token, ctx.lifetimes}
            :error -> {true, Map.put(ctx.lifetimes, name, token)}
          end

        {ok(%{
           "id" => id,
           "matches_name" => matches_name,
           "same_as_query" => same_as_query,
           "unique_for_name" => unique_for_name
         }), %{ctx | lifetimes: lifetimes}}

      {:error, reason} ->
        {err(reason), ctx}
    end
  end

  defp do_op(["inspect_entity", label | _], ctx) do
    case OdgnEcs.Inspect.entity(ctx.world, resolve_eid(label, ctx.ids)) do
      {:ok, entity} -> {ok(entity && entity.components), ctx}
      {:error, reason} -> {err(reason), ctx}
    end
  end

  defp do_op(["inspect_definitions", query | _], ctx) do
    case OdgnEcs.Inspect.definitions(ctx.world, options(query, ctx.ids)) do
      {:ok, defs} -> {ok(Enum.map(defs, & &1.name)), ctx}
      {:error, reason} -> {err(reason), ctx}
    end
  end

  defp do_op(["inspect_entities", query | _], ctx) do
    case OdgnEcs.Inspect.entities(ctx.world, query |> resolve(ctx.ids) |> options(ctx.ids)) do
      {:ok, entities} -> {ok(Enum.map(entities, & &1.id)), ctx}
      {:error, reason} -> {err(reason), ctx}
    end
  end

  defp do_op(["inspect_references", label, direction, page | _], ctx) do
    case OdgnEcs.Inspect.references(
           ctx.world,
           resolve_eid(label, ctx.ids),
           String.to_existing_atom(direction),
           options(page, ctx.ids)
         ) do
      {:ok, refs} ->
        matches_endpoint = fn %{id: eid, lifetime: token} ->
          match?({:ok, %{id: ^eid, lifetime: ^token}}, OdgnEcs.Inspect.entity(ctx.world, eid))
        end

        rows =
          Enum.map(refs, fn r ->
            %{
              "component" => r.component,
              "holder_id" => r.holder.id,
              "holder_ok" => matches_endpoint.(r.holder),
              "on_delete" => Atom.to_string(r.on_delete),
              "pending_ok" => true,
              "property" => r.property,
              "target_id" => r.target.id,
              "target_ok" => matches_endpoint.(r.target)
            }
          end)

        {ok(rows), ctx}

      {:error, reason} ->
        {err(reason), ctx}
    end
  end

  defp do_op(["inspect_changes", page | _], ctx) do
    case OdgnEcs.Inspect.changes(ctx.world, options(page, ctx.ids)) do
      {:ok, entries} ->
        rows =
          Enum.map(entries, fn e ->
            [e.id, e.component, Atom.to_string(e.kind), e.data, e.lifetime]
          end)

        {ok(rows), ctx}

      {:error, reason} ->
        {err(reason), ctx}
    end
  end

  defp do_op(["start_recording", name, opts], ctx) do
    case OdgnEcs.Inspect.start_recording(ctx.world, recording_opts(opts)) do
      {:ok, handle} -> {ok(nil), %{ctx | recordings: Map.put(ctx.recordings, name, handle)}}
      {:error, reason} -> {err(reason), ctx}
    end
  end

  defp do_op(["detach", name], ctx) do
    :ok = OdgnEcs.Recording.detach(Map.fetch!(ctx.recordings, name))
    {ok(nil), ctx}
  end

  defp do_op(["execution_log", name, cursor | _], ctx) do
    handle = Map.fetch!(ctx.recordings, name)
    page = OdgnEcs.Recording.read(handle, after: cursor)

    rows =
      for record <- page.records do
        case record do
          %{type: :system} ->
            matches =
              if record[:matches] do
                for match <- record.matches do
                  label =
                    case Enum.find(ctx.ids, fn {_l, id} -> id == match.id end) do
                      {l, _} -> l
                      nil -> nil
                    end

                  %{
                    "label" => label,
                    "lifetime_ok" =>
                      label != nil and Map.get(ctx.lifetimes, label) == match.lifetime
                  }
                end
              end

            %{
              "at" => record.at,
              "context" => record.context,
              "matched" => record.matched,
              "matches" => matches,
              "name" => record[:name],
              "omitted" => Enum.map(record.omitted, &Atom.to_string/1),
              "sequence" => record.sequence,
              "time_source" => Atom.to_string(record.time_source),
              "transactional" => record.transactional,
              "type" => "system"
            }

          %{type: :outcome} ->
            %{
              "duration_ok" => is_float(record.duration_ms) and record.duration_ms >= 0,
              "execution" => record.execution,
              "outcome" => Atom.to_string(record.outcome),
              "sequence" => record.sequence,
              "type" => "outcome"
            }

          %{type: :transaction} ->
            %{
              "commit" => record.commit,
              "execution" => record.execution,
              "outcome" => Atom.to_string(record.outcome),
              "sequence" => record.sequence,
              "type" => "transaction"
            }

          %{type: :change} ->
            %{
              "commit" => record.commit,
              "component" => record.component,
              "sequence" => record.sequence,
              "type" => "change"
            }
        end
      end

    {ok(%{"rows" => rows, "status" => Atom.to_string(page.status)}), ctx}
  end

  defp do_op(["recording", name, opts | _], ctx) do
    handle = Map.fetch!(ctx.recordings, name)
    page = OdgnEcs.Recording.read(handle, recording_opts(opts))
    {ok(page |> JSON.encode!() |> JSON.decode!()), ctx}
  end

  defp do_op(["inspect_busy", label], ctx) do
    id = resolve_eid(label, ctx.ids)

    status_of = fn
      {:error, reason} -> Atom.to_string(reason)
      {:ok, _} -> "ok"
    end

    statuses = [
      status_of.(OdgnEcs.Inspect.start_recording(ctx.world, max_records: 0)),
      status_of.(OdgnEcs.Inspect.changes(ctx.world, offset: -1)),
      status_of.(OdgnEcs.Inspect.clocks(ctx.world)),
      status_of.(OdgnEcs.Inspect.schedules(ctx.world, [], :caller, limit: -1)),
      status_of.(OdgnEcs.Inspect.references(ctx.world, id, :incoming)),
      status_of.(OdgnEcs.Inspect.references(ctx.world, id, :outgoing, limit: -1)),
      status_of.(OdgnEcs.Inspect.entity(ctx.world, id)),
      status_of.(OdgnEcs.Inspect.entities(ctx.world)),
      status_of.(OdgnEcs.Inspect.definitions(ctx.world)),
      status_of.(OdgnEcs.Inspect.definitions(ctx.world, limit: -1)),
      status_of.(OdgnEcs.Inspect.entities(ctx.world, offset: -1))
    ]

    {ok(statuses), ctx}
  end

  defp do_op(["inspect_schedules", names, source, page | _], ctx) do
    time_source = String.to_existing_atom(source)
    named = Enum.map(names, &Map.fetch!(ctx.systems, &1))

    case OdgnEcs.Inspect.schedules(ctx.world, named, time_source, options(page, ctx.ids)) do
      {:ok, entries} ->
        rows =
          Enum.map(entries, fn e ->
            %{
              "every" => e.every,
              "name" => e.name,
              "next_due" => e.next_due,
              "recorded_at" => e.recorded_at,
              "time_source" => Atom.to_string(e.time_source)
            }
          end)

        {ok(rows), ctx}

      {:error, reason} ->
        {err(reason), ctx}
    end
  end

  defp do_op(["subscribe", name, raw_opts | _], ctx) do
    opts = subscription_opts(raw_opts, ctx.ids)

    case OdgnEcs.subscribe(ctx.world, opts) do
      {:ok, sub, items} ->
        fresh = fresh_query_items(ctx.world, opts)
        entry = %{sub: sub, opts: opts, client: items}
        next_ctx = %{ctx | subscriptions: Map.put(ctx.subscriptions, name, entry)}

        {ok(%{
           "items" => Enum.map(items, &encode_sub_item/1),
           "matches_fresh" => items_equal?(ctx.world, items, fresh)
         }), next_ctx}

      {:error, %Error{kind: kind}} ->
        {err(kind), ctx}

      {:error, reason} ->
        {err(reason), ctx}
    end
  end

  defp do_op(["pull_subscription", name | _], ctx) do
    entry = Map.fetch!(ctx.subscriptions, name)

    case OdgnEcs.Subscription.pull(entry.sub) do
      {:ok, delta} ->
        {applied_ok, next_client} = apply_delta_to_client(entry.client, delta)
        fresh = fresh_query_items(ctx.world, entry.opts)
        next_ctx = put_in(ctx, [:subscriptions, name, :client], next_client)

        {ok(%{
           "status" => "ok",
           "delta" => encode_sub_delta(delta),
           "matches_fresh" => applied_ok and items_equal?(ctx.world, next_client, fresh)
         }), next_ctx}

      {:resync_required, reason} ->
        {ok(%{"status" => "resync_required", "reason" => Atom.to_string(reason)}), ctx}

      {:error, :busy} ->
        {ok(%{"status" => "busy"}), ctx}

      {:error, :disposed} ->
        {ok(%{"status" => "disposed"}), ctx}

      {:error, {:failed, kind}} ->
        {ok(%{"status" => "failed", "error" => "subscription_failed", "errorKind" => kind}), ctx}

      {:error, %Error{kind: kind}} ->
        {err(kind), ctx}

      {:error, reason} ->
        {err(reason), ctx}
    end
  end

  defp do_op(["resync_subscription", name | _], ctx) do
    entry = Map.fetch!(ctx.subscriptions, name)

    case OdgnEcs.Subscription.resync(entry.sub) do
      {:ok, items} ->
        fresh = fresh_query_items(ctx.world, entry.opts)
        next_ctx = put_in(ctx, [:subscriptions, name, :client], items)

        {ok(%{
           "status" => "ok",
           "items" => Enum.map(items, &encode_sub_item/1),
           "matches_fresh" => items_equal?(ctx.world, items, fresh)
         }), next_ctx}

      {:error, :busy} ->
        {ok(%{"status" => "busy"}), ctx}

      {:error, :disposed} ->
        {ok(%{"status" => "disposed"}), ctx}

      {:error, {:failed, kind}} ->
        {ok(%{"status" => "failed", "error" => "subscription_failed", "errorKind" => kind}), ctx}

      {:error, %Error{kind: kind}} ->
        {err(kind), ctx}

      {:error, reason} ->
        {err(reason), ctx}
    end
  end

  defp do_op(["dispose_subscription", name], ctx) do
    entry = Map.fetch!(ctx.subscriptions, name)
    :ok = OdgnEcs.Subscription.dispose(entry.sub)
    {ok(nil), ctx}
  end

  defp do_op(["arm", names, now], ctx) do
    named = Enum.map(names, &Map.fetch!(ctx.systems, &1))
    :ok = System.arm(ctx.world, named, now)
    {ok(nil), ctx}
  end

  defp do_op(["due", names, now | _], ctx) do
    named = Enum.map(names, &Map.fetch!(ctx.systems, &1))
    {ok(Enum.map(System.due(ctx.world, named, now), & &1.name)), ctx}
  end

  defp do_op(["next_due", names | _], ctx) do
    named = Enum.map(names, &Map.fetch!(ctx.systems, &1))
    {ok(System.next_due(ctx.world, named)), ctx}
  end

  defp do_op(["run", name, now | _], ctx) do
    ran =
      for e <- System.run(ctx.world, Map.fetch!(ctx.systems, name), now, nil) do
        case e do
          {eid, data} -> [eid, data]
          eid -> eid
        end
      end

    {ok(ran), ctx}
  end

  def snapshot_committed(world) do
    in_transaction = world.backend.in_transaction?(world.state)

    if in_transaction do
      :ok = OdgnEcs.rollback(world)
    end

    definitions =
      world
      |> OdgnEcs.definitions()
      |> Map.values()
      |> Enum.sort_by(& &1.name)
      |> Enum.map(fn c ->
        %{
          "columns" =>
            Enum.map(c.columns, fn col ->
              %{
                "case_insensitive" => col.case_insensitive,
                "default" => col.default,
                "index" => col.index,
                "name" => col.name,
                "on_delete" => Atom.to_string(col.on_delete),
                "optional" => col.optional,
                "type" => Atom.to_string(col.type),
                "unique" => col.unique
              }
            end),
          "name" => c.name
        }
      end)

    entities =
      for eid <- OdgnEcs.entities(world),
          do: [eid, OdgnEcs.components(world, eid)]

    changes = take_changes_list(world)

    collections =
      Map.new(OdgnEcs.host_collections(world), fn {k, v} -> {k, Atom.to_string(v)} end)

    host_items =
      Map.new(collections, fn {name, _type} ->
        {:ok, rows} = OdgnEcs.host_scan(world, name, [])
        {name, Enum.map(rows, fn {k, v} -> [k, v] end)}
      end)

    %{
      "changes" => changes,
      "definitions" => definitions,
      "entities" => entities,
      "host_collections" => collections,
      "host_items" => host_items,
      "in_transaction" => in_transaction
    }
  end

  defp take_changes_list(world) do
    for {eid, name, kind, data} <- OdgnEcs.take_changes(world),
        do: [eid, name, Atom.to_string(kind), data]
  end

  def component(%{"name" => name, "columns" => columns}) do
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

  defp resolve_eid(id, _ids) when is_integer(id), do: id

  defp resolve_eid(label, ids) when is_binary(label) do
    case Map.fetch(ids, label) do
      {:ok, id} -> id
      :error -> raise "Unknown label #{label}"
    end
  end

  defp resolve_eid(other, _ids), do: other

  def resolve(%{"$ref" => id}, _ids) when is_integer(id), do: id
  def resolve(%{"$ref" => label}, ids), do: Map.fetch!(ids, label)
  def resolve(map, ids) when is_map(map), do: Map.new(map, fn {k, v} -> {k, resolve(v, ids)} end)
  def resolve(list, ids) when is_list(list), do: Enum.map(list, &resolve(&1, ids))
  def resolve(v, _ids), do: v

  defp recording_opts(opts),
    do: Enum.map(opts, fn {key, value} -> {String.to_existing_atom(key), value} end)

  defp subscription_opts(raw, ids) do
    resolved = resolve(raw, ids)

    base =
      options(Map.take(resolved, ["with", "where", "eids", "order_by", "limit", "offset"]), ids)

    extras =
      Enum.flat_map(resolved, fn
        {"select", v} -> [select: v]
        {"max_changes", v} -> [max_changes: v]
        {"max_bytes", v} -> [max_bytes: v]
        _ -> []
      end)

    base ++ extras
  end

  defp fresh_query_items(world, opts) do
    select_names = Keyword.get(opts, :select, [])
    offset = Keyword.get(opts, :offset, 0)
    limit = Keyword.get(opts, :limit, nil)
    query_opts = Keyword.take(opts, [:with, :where, :eids, :order_by])
    all = OdgnEcs.select(world, select_names, query_opts)

    sliced =
      if limit == nil,
        do: Enum.drop(all, offset),
        else: all |> Enum.drop(offset) |> Enum.take(limit)

    Enum.map(sliced, fn {id, data} ->
      {:ok, gen} = OdgnEcs.entity_generation(world, id)
      ident = OdgnEcs.Inspect.identity(world, id, gen)
      %{id: ident.id, lifetime: ident.lifetime, components: data}
    end)
  end

  defp apply_delta_to_client(client, delta) do
    remove_keys =
      MapSet.new(
        Enum.map(delta.left, &{&1.id, &1.lifetime}) ++
          Enum.map(delta.moved, &{&1.id, &1.lifetime})
      )

    moved_keys = MapSet.new(delta.moved, &{&1.id, &1.lifetime})

    {kept_rev, moved_map, removed_count} =
      Enum.reduce(client, {[], %{}, 0}, fn item, {k_acc, m_acc, cnt} ->
        key = {item.id, item.lifetime}

        if MapSet.member?(remove_keys, key) do
          m_acc = if MapSet.member?(moved_keys, key), do: Map.put(m_acc, key, item), else: m_acc
          {k_acc, m_acc, cnt + 1}
        else
          {[item | k_acc], m_acc, cnt}
        end
      end)

    kept = Enum.reverse(kept_rev)

    if removed_count != MapSet.size(remove_keys) do
      {false, kept}
    else
      inserts =
        Enum.map(delta.entered, fn e ->
          {e.index, %{id: e.id, lifetime: e.lifetime, components: e.components}}
        end) ++
          Enum.map(delta.moved, fn m ->
            {m.index, Map.get(moved_map, {m.id, m.lifetime})}
          end)

      if Enum.any?(inserts, fn {_, item} -> is_nil(item) end) do
        {false, kept}
      else
        {ins_ok, after_inserts} =
          inserts
          |> Enum.sort_by(&elem(&1, 0))
          |> Enum.reduce_while({true, kept}, fn {idx, item}, {true, list} ->
            if idx < 0 or idx > length(list) do
              {:halt, {false, list}}
            else
              {:cont, {true, List.insert_at(list, idx, item)}}
            end
          end)

        if not ins_ok do
          {false, after_inserts}
        else
          updates_by_key = Map.new(delta.updated, &{{&1.id, &1.lifetime}, &1.components})

          {final_rev, applied_keys} =
            Enum.reduce(after_inserts, {[], MapSet.new()}, fn item, {acc, seen} ->
              key = {item.id, item.lifetime}

              case Map.fetch(updates_by_key, key) do
                :error ->
                  {[item | acc], seen}

                {:ok, patch} ->
                  comps =
                    Enum.reduce(patch, item.components, fn
                      {comp, nil}, m -> Map.delete(m, comp)
                      {comp, val}, m -> Map.put(m, comp, val)
                    end)

                  {[%{item | components: comps} | acc], MapSet.put(seen, key)}
              end
            end)

          {MapSet.size(applied_keys) == map_size(updates_by_key), Enum.reverse(final_rev)}
        end
      end
    end
  end

  defp items_equal?(world, a, b) when length(a) == length(b) do
    Enum.zip(a, b)
    |> Enum.all?(fn {x, y} ->
      x.id == y.id and x.lifetime == y.lifetime and
        map_size(x.components) == map_size(y.components) and
        Enum.all?(x.components, fn {comp_name, data_a} ->
          case {OdgnEcs.component(world, comp_name), Map.fetch(y.components, comp_name)} do
            {nil, _} ->
              false

            {_, :error} ->
              false

            {comp, {:ok, data_b}} ->
              Enum.all?(comp.columns, fn col ->
                OdgnEcs.Condition.matches?(
                  col,
                  :==,
                  Map.get(data_a, col.name),
                  Map.get(data_b, col.name)
                )
              end)
          end
        end)
    end)
  end

  defp items_equal?(_world, _a, _b), do: false

  defp encode_sub_item(%{id: id, lifetime: lt, components: comps}) do
    %{"id" => id, "lifetime" => lt, "components" => comps}
  end

  defp encode_sub_delta(%{left: left, entered: entered, moved: moved, updated: updated}) do
    %{
      "left" => Enum.map(left, &%{"id" => &1.id, "lifetime" => &1.lifetime}),
      "entered" =>
        Enum.map(
          entered,
          &%{
            "id" => &1.id,
            "lifetime" => &1.lifetime,
            "index" => &1.index,
            "components" => &1.components
          }
        ),
      "moved" =>
        Enum.map(moved, &%{"id" => &1.id, "lifetime" => &1.lifetime, "index" => &1.index}),
      "updated" =>
        Enum.map(
          updated,
          &%{"id" => &1.id, "lifetime" => &1.lifetime, "components" => &1.components}
        )
    }
  end

  def options(query, ids) do
    Enum.flat_map(query, fn
      {"with", names} ->
        [with: names]

      {"where", conds} ->
        [where: Enum.map(conds, &condition/1)]

      {"eids", labels} ->
        [
          eids:
            Enum.map(labels, fn
              id when is_integer(id) -> id
              label -> Map.get(ids, label, -1)
            end)
        ]

      {"order_by", orders} ->
        [order_by: Enum.map(orders, &order/1)]

      {"limit", n} ->
        [limit: n]

      {"offset", n} ->
        [offset: n]
    end)
  end

  defp condition([c, p, v]), do: {c, p, v}
  defp condition([c, p, op, v]), do: {c, p, String.to_existing_atom(op), v}

  defp order([c, p]), do: {c, p}
  defp order([c, p, dir]), do: {c, p, String.to_existing_atom(dir)}
end
