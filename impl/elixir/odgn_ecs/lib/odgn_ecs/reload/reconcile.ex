defmodule OdgnEcs.Reload.Reconcile do
  @moduledoc false
  def issue(status, kind, message, entity \\ nil, path \\ [], values \\ nil) do
    component = List.first(path)
    block = entity && entity.component_provenance[component]

    origin =
      case path do
        [_, prop | _] when not is_nil(entity) -> entity.provenance[component][prop]
        _ -> block
      end

    location =
      cond do
        origin -> origin.winner.location
        block -> block.winner.location
        entity -> entity.meta.location
        true -> %{source: "<input>", line: 1, column: 1}
      end

    related = if origin, do: Enum.map(Enum.drop(origin.history, -1), & &1.location), else: []

    Map.merge(location, %{
      status: status,
      kind: kind,
      message: message,
      name: entity && entity.name,
      path: path,
      values: values,
      provenance: origin,
      related: related
    })
  end

  defp state(:absent), do: %{present: false}
  defp state(value), do: %{present: true, value: value}

  # Presence is reconciled as a whole unless all three versions have the block.
  def merge(entity, baseline, current, candidate) do
    {components, {changes, errors}} = combine(entity, [], baseline, current, candidate, {[], []})
    {%{components: components, changes: Enum.reverse(changes)}, errors}
  end

  defp combine(entity, path, old, live, next, acc) do
    keys = (Map.keys(old) ++ Map.keys(live) ++ Map.keys(next)) |> Enum.uniq() |> Enum.sort()

    Enum.reduce(keys, {%{}, acc}, fn key, {result, acc} ->
      a = Map.get(old, key, :absent)
      b = Map.get(live, key, :absent)
      c = Map.get(next, key, :absent)

      {value, acc} =
        if path == [] && is_map(a) && is_map(b) && is_map(c) do
          combine(entity, [key], a, b, c, acc)
        else
          decide(entity, path ++ [key], a, b, c, acc)
        end

      if value == :absent, do: {result, acc}, else: {Map.put(result, key, value), acc}
    end)
  end

  defp decide(_, _, a, b, c, acc) when a == b and b == c, do: {b, acc}

  defp decide(entity, path, a, b, c, {changes, errors}) do
    values = %{baseline: state(a), live: state(b), candidate: state(c)}

    action =
      cond do
        b == c -> :agree
        a == b -> :apply
        a == c -> :preserve
        true -> :conflict
      end

    if action == :conflict do
      kind = if length(path) == 1, do: :component_conflict, else: :property_conflict

      error =
        issue(
          :conflict,
          kind,
          "Play and EDL changed '#{Enum.join(path, ".")}' differently.",
          entity,
          path,
          values
        )

      {b, {changes, [error | errors]}}
    else
      change = Map.merge(values, %{action: action, path: path})
      {if(action == :apply, do: c, else: b), {[change | changes], errors}}
    end
  end
end
