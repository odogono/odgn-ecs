defmodule OdgnEcsTalk.Reload do
  @moduledoc false

  # Expand paths to loaded Scripts, including copies at distinct Message Path
  # positions. Never manufacture a missing Script during a preview.
  def review(talk, world, edits) do
    with true <- world.cache == talk.world.cache and not OdgnEcsTalk.stopped?(talk),
         {:ok, replacements} <- expand(talk, edits),
         baseline = Enum.map(replacements, &%{name: &1.name, source: &1.previous}),
         {:ok, %{changes: []}} <- preview(talk.group, baseline),
         {:ok, %{findings: []} = evidence} <- preview(talk.group, candidates(replacements)) do
      {:ok, Map.put(evidence, :replacements, replacements)}
    else
      _ -> :unsupported
    end
  end

  defp expand(talk, edits) do
    Enum.reduce_while(edits, {:ok, []}, fn {owner, previous, source}, {:ok, acc} ->
      names =
        case owner do
          %{kind: :entity, eid: id} ->
            [:ets.lookup_element(talk.table, {:entity_script, id}, 2, nil)]

          %{kind: :atom, name: atom} ->
            copies = for [name] <- :ets.match(talk.table, {{:copy, :"$1"}, atom}), do: name
            [atom | Enum.sort(copies)]
        end

      if is_binary(previous) and is_binary(source) and
           Enum.all?(names, &matches?(talk, &1, owner, previous)) do
        rows = for name <- names, do: %{name: name, previous: previous, source: source}
        {:cont, {:ok, rows ++ acc}}
      else
        {:halt, :unsupported}
      end
    end)
  end

  defp matches?(talk, name, owner, source) do
    case :ets.lookup_element(talk.table, {:script_meta, name}, 2, nil) do
      %{owner: actual, source_identity: identity} ->
        expected =
          case owner do
            %{kind: :atom, name: atom} -> {:atom, atom}
            %{kind: :entity, eid: id} -> {:entity, id}
          end

        actual == expected and identity == OdgnEcsTalk.source_identity(source) and
          case expected do
            {:atom, atom} ->
              match?({^source, _}, :ets.lookup_element(talk.table, {:source, atom}, 2, nil))

            _ ->
              true
          end

      _ ->
        false
    end
  end

  defp candidates(rows), do: Enum.map(rows, &Map.take(&1, [:name, :source]))

  # A Host can drop a preview without telling us. Keep immutable evidence
  # instead of retaining an unbounded number of plans in the Group owner.
  defp preview(group, candidates) do
    case NorthTalk.preflight_reload(group, candidates) do
      {:ok, %{status: :ready, plan: plan} = result} ->
        :ok = NorthTalk.release_reload_plan(plan)
        {:ok, Map.take(result, [:findings, :changes])}

      _ ->
        :unsupported
    end
  end

  def prepare(talk, review, runtime \\ NorthTalk) do
    group = talk.group

    with false <- OdgnEcsTalk.stopped?(talk),
         {:ok, %{status: :ready, plan: plan} = fresh} <-
           NorthTalk.preflight_reload(group, candidates(review.replacements)) do
      if fresh.changes == review.changes and fresh.findings == review.findings do
        reserve(talk, plan, review.replacements, runtime)
      else
        :ok = NorthTalk.release_reload_plan(plan)
        {:stale, :script_changed}
      end
    else
      _ -> {:stale, :script_changed}
    end
  end

  # The query is ordered after preparation on the same Group owner.
  defp prepare_or_query(runtime, group, plan, id) do
    runtime.prepare_reload(group, plan, id)
  catch
    :exit, {:timeout, _} ->
      case runtime.reload_attempt(group, id) do
        {:error, %NorthTalk.HostError{code: "invalid value"}} = missing -> missing
        {:error, reason} -> {:uncertain, reason}
        result -> result
      end
  end

  defp reserve(talk, plan, replacements, runtime) do
    id = Base.url_encode64(:crypto.strong_rand_bytes(18))

    if :ets.insert_new(talk.table, {:reload_attempt, id}) do
      reserve_claimed(talk, plan, replacements, runtime, id)
    else
      :ok = NorthTalk.release_reload_plan(plan)
      {:stale, :attempt_held}
    end
  end

  # Only failures after claiming the id can leave an unknown reservation.
  defp reserve_claimed(talk, plan, replacements, runtime, id) do
    case prepare_or_query(runtime, talk.group, plan, id) do
      {:ok, %{status: :prepared} = prepared} ->
        {:ok,
         fn decision ->
           case decision do
             :abort ->
               %{status: :aborted} = NorthTalk.abort!(prepared)
               :ok = NorthTalk.release_reload_plan(plan)

             :publish ->
               %{status: :published} = NorthTalk.publish!(prepared)
               update_sources(talk, replacements)
           end

           :ok = NorthTalk.release_reload_attempt(talk.group, id)
           :ets.delete(talk.table, :reload_attempt)
         end}

      {:uncertain, reason} ->
        {:uncertain, reason}

      {:ok, %{status: :stale}} ->
        # NorthTalk releases stale plans itself (release_reload_plan/1).
        :ets.delete(talk.table, :reload_attempt)
        {:stale, :script_changed}

      {:error, %NorthTalk.HostError{code: "instance lost"} = reason} ->
        {:uncertain, reason}

      {:error, reason} ->
        :ets.delete(talk.table, :reload_attempt)
        :ok = NorthTalk.release_reload_plan(plan)
        {:failed, reason}
    end
  catch
    kind, reason ->
      if OdgnEcsTalk.reload_attempt_id(talk) == id,
        do: {:uncertain, {kind, reason}},
        else: {:failed, {kind, reason}}
  end

  defp update_sources(talk, replacements) do
    for %{name: name, source: source} <- replacements do
      key = {:script_meta, name}
      meta = :ets.lookup_element(talk.table, key, 2)

      :ets.insert(
        talk.table,
        {key, %{meta | source_identity: OdgnEcsTalk.source_identity(source)}}
      )

      if meta.owner == {:atom, name} do
        {_, opts} = :ets.lookup_element(talk.table, {:source, name}, 2, {nil, []})
        :ets.insert(talk.table, {{:source, name}, {source, opts}})
      end
    end

    :ets.update_counter(talk.table, :reload_revision, {2, 1}, {:reload_revision, 0})
  end
end
