defmodule OdgnEdl.References do
  @moduledoc false
  alias OdgnEdl.{Error, Ref}

  # Resolve paths through the effective source before defaults. Bare
  # References keep their original locations until the World supplies IDs.
  def resolve(entities, errors) do
    named =
      Enum.reduce(entities, %{}, fn e, acc ->
        Map.update(acc, e.name, e, fn _ -> :ambiguous end)
      end)

    {entities, {_, errors}} =
      Enum.map_reduce(entities, {%{}, errors}, fn e, state ->
        {values, state} = walk(e.components, [], state, resolver(named, e.name, MapSet.new()))
        {%{e | components: values}, state}
      end)

    {entities, errors}
  end

  defp resolver(named, owner, seen) do
    fn %Ref{name: name, path: steps} = ref, path, {cache, errors} = state ->
      fail = fn kind, message ->
        error = Error.at(kind, message, ref.location, owner, path)
        {nil, {cache, [error | errors]}}
      end

      cond do
        Map.has_key?(cache, ref) ->
          {cache[ref], state}

        MapSet.member?(seen, ref) ->
          fail.(:circular, "Circular Reference #{show(ref)}")

        named[name] == :ambiguous ->
          {nil, state}

        is_nil(named[name]) ->
          fail.(:unknown_reference, "Unknown Entity #{show(ref)}")

        steps == [] ->
          {ref, state}

        true ->
          [component | keys] = steps

          case lookup(named[name].components, component, keys) do
            {:ok, value} ->
              next = resolver(named, name, MapSet.put(seen, ref))
              {result, {cache, errors}} = walk(value, Enum.map(steps, &to_string/1), state, next)
              {result, {Map.put(cache, ref, result), errors}}

            :missing_component ->
              fail.(:missing_component, "#{show(ref)}: no such Component")

            :missing_property ->
              fail.(:missing_property, "#{show(ref)}: no such property")
          end
      end
    end
  end

  defp lookup(components, component, keys) do
    case Map.fetch(components, component) do
      :error -> :missing_component
      {:ok, data} -> step(data, keys)
    end
  end

  defp step(value, []), do: {:ok, value}
  defp step(%Ref{}, _), do: :missing_property
  defp step(map, [k | rest]) when is_map_key(map, k), do: step(Map.fetch!(map, k), rest)

  defp step(list, [i | rest]) when is_list(list) and is_integer(i) and i >= 0 do
    case Enum.fetch(list, i) do
      :error -> :missing_property
      {:ok, value} -> step(value, rest)
    end
  end

  defp step(_, _), do: :missing_property
  defp show(%Ref{name: name, path: path}), do: Enum.join(["$" <> name | path], ".")

  def check_live(_, [], _), do: :ok

  def check_live(entities, missing, build?) do
    deleted = MapSet.new(missing, & &1.name)

    entities
    |> Enum.reject(&(MapSet.member?(deleted, &1.name) or (is_nil(&1.name) and not build?)))
    |> Enum.reduce([], fn e, errors ->
      {_, errors} =
        walk(e.components, [], errors, fn ref, path, acc ->
          if MapSet.member?(deleted, ref.name) do
            {nil,
             [
               Error.at(
                 :unknown_reference,
                 "#{show(ref)} has no live Entity",
                 ref.location,
                 e.name,
                 path
               )
               | acc
             ]}
          else
            {ref, acc}
          end
        end)

      errors
    end)
    |> Error.collect()
  end

  def bind(components, ids) do
    {bound, _} = walk(components, [], nil, fn ref, _, _ -> {Map.fetch!(ids, ref.name), nil} end)
    bound
  end

  @doc false
  def map_refs(value, acc, visit), do: walk(value, [], acc, visit)

  defp walk(%Ref{} = ref, path, state, visit), do: visit.(ref, path, state)

  defp walk(list, path, state, visit) when is_list(list) do
    list
    |> Enum.with_index()
    |> Enum.map_reduce(state, fn {v, i}, acc -> walk(v, path ++ [to_string(i)], acc, visit) end)
  end

  defp walk(map, path, state, visit) when is_map(map) do
    {entries, state} =
      Enum.map_reduce(map, state, fn {k, v}, acc ->
        {value, acc} = walk(v, path ++ [k], acc, visit)
        {{k, value}, acc}
      end)

    {Map.new(entries), state}
  end

  defp walk(value, _, state, _), do: {value, state}
end
