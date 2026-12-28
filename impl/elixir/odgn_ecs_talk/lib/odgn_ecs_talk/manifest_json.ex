defmodule OdgnEcsTalk.ManifestJSON do
  @moduledoc false

  # NorthTalk's Elixir package does not yet export Host Manifests. Keep the
  # field order and escaping of exportManifest, including controls as \u00xx.
  def encode(owner, components, selected, messages, strict, access) do
    receiver = if strict, do: "receiver", else: "entity"

    messages =
      Enum.map(messages, fn m ->
        Keyword.update!(m, :receivers, fn kinds ->
          kinds
          |> Enum.map(fn
            "entity" -> receiver
            "atom" -> "atom"
          end)
          |> Enum.sort()
        end)
      end)

    atom = [name: "atom", props: [], parentKinds: ["atom"]]
    kinds = [atom, entity("entity", components, strict)]
    kinds = if strict, do: kinds ++ [entity("receiver", selected, true)], else: kinds

    data = [
      kind: "odgn-ecs",
      version: "1",
      language: "1.0-rc.6",
      grants: grants(access),
      libraries: [],
      messages: messages,
      objectKinds: kinds,
      objects: [],
      ownerKind: if(owner.kind == :atom, do: "atom", else: receiver)
    ]

    IO.iodata_to_binary([json(data), "\n"])
  end

  defp cost(n), do: [fuel: n, alloc: 0]

  defp grants(access) do
    now = [
      name: "now",
      mode: "immediate",
      ask: "for",
      args: [],
      result: "instant",
      cost: cost(1),
      errors: []
    ]

    clock = [name: "clock", capability: "clock", operations: [now]]
    ops = OdgnEcsTalk.world_operations(access) |> Enum.sort() |> Enum.map(&operation/1)

    if ops == [],
      do: [clock],
      else: [clock, [name: "world", capability: "world", operations: ops]]
  end

  defp operation({name, op}) do
    mode = if op[:mode] == :fire_and_forget, do: "fire-and-forget", else: "immediate"

    [
      name: name,
      mode: mode,
      args: op[:args],
      result: op[:result],
      cost: cost(op[:cost]),
      segmentBound: op[:segment_bound],
      command: op[:command]
    ]
    |> Enum.reject(fn {_, v} -> is_nil(v) end)
  end

  defp entity(name, components, strict) do
    props =
      for c <- components do
        fields = for col <- c.columns, do: [key: col.name, shape: column(col)]

        [
          name: c.name,
          shape: [optional: [map: fields]],
          readOnly: true,
          getCost: cost(1),
          setCost: cost(0)
        ]
      end

    kind = [name: name, props: props, parentKinds: ["atom"]]

    if strict,
      do: kind,
      else:
        kind ++
          [
            elements: [
              shape: [object: "entity"],
              countCost: cost(2),
              atCost: cost(2),
              findCost: cost(2)
            ]
          ]
  end

  defp column(%{type: :eid}), do: [optional: [object: "entity"]]

  defp column(%{type: type, optional: nullable}) do
    shape =
      case type do
        t when t in [:int, :float] -> "number"
        :boolean -> "boolean"
        :array -> [list: "value"]
        :json -> "value"
        _ -> "text"
      end

    if nullable, do: [optional: shape], else: shape
  end

  # Ordered keyword lists are objects. The runtime's operation Shapes also
  # use single-key maps. An empty list always denotes a JSON array.
  defp json([{_, _} | _] = fields),
    do: [
      "{",
      Enum.map_intersperse(fields, ",", fn {k, v} -> [json(to_string(k)), ":", json(v)] end),
      "}"
    ]

  defp json(m) when is_map(m) and map_size(m) == 1, do: json(Map.to_list(m))
  defp json(xs) when is_list(xs), do: ["[", Enum.map_intersperse(xs, ",", &json/1), "]"]

  defp json(s) when is_binary(s) do
    escaped =
      Regex.replace(~r/[\x00-\x1f"\\]/, s, fn
        <<b>> when b < 32 -> "\\u" <> Base.encode16(<<0, b>>, case: :lower)
        ch -> "\\" <> ch
      end)

    ["\"", escaped, "\""]
  end

  defp json(v) when is_boolean(v) or is_integer(v), do: to_string(v)
end
