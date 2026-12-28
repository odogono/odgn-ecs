defmodule OdgnEcsTalk.ManifestJSON do
  @moduledoc false

  # NorthTalk's Elixir package does not yet export Host Manifests. Keep the
  # field order and escaping of exportManifest, including controls as \u00xx.
  alias Jason.OrderedObject
  alias OdgnEcsTalk.Builtins
  @atom Builtins.atom()
  @entity Builtins.entity()

  def context(components, messages, strict, access) do
    receiver = if strict, do: "receiver", else: @entity

    declarations =
      Enum.map(messages, fn m ->
        m
        |> Keyword.update!(:receivers, fn kinds ->
          kinds
          |> Enum.map(fn
            @entity -> receiver
            @atom -> @atom
          end)
          |> Enum.sort()
        end)
        |> OrderedObject.new()
      end)

    atom = OrderedObject.new(name: @atom, props: [], parentKinds: [@atom])

    %{
      components: components,
      strict: strict,
      receiver: receiver,
      grants: grants(access),
      messages: declarations,
      kinds: [atom, entity(@entity, components, strict)]
    }
  end

  def encode(context, owner, node) do
    kinds =
      if context.strict do
        selected =
          Enum.filter(context.components, fn c ->
            Map.has_key?(node.components, c.name) or
              (c.name == "edl_definition" and owner.kind == :entity and node.name != nil)
          end)

        context.kinds ++ [entity(context.receiver, selected, true)]
      else
        context.kinds
      end

    data =
      OrderedObject.new(
        kind: "odgn-ecs",
        version: "1",
        language: "1.0-rc.6",
        grants: context.grants,
        libraries: [],
        messages: context.messages,
        objectKinds: kinds,
        objects: [],
        ownerKind: if(owner.kind == :atom, do: @atom, else: context.receiver)
      )

    IO.iodata_to_binary([json(data), "\n"])
  end

  defp cost(n), do: OrderedObject.new(fuel: n, alloc: 0)

  defp grants(access) do
    now =
      OrderedObject.new(
        name: "now",
        mode: "immediate",
        ask: Builtins.clock_now()[:ask],
        args: [],
        result: "instant",
        cost: cost(Builtins.clock_now()[:cost]),
        errors: []
      )

    clock = OrderedObject.new(name: "clock", capability: "clock", operations: [now])
    ops = OdgnEcsTalk.world_operations(access) |> Enum.sort() |> Enum.map(&operation/1)

    if ops == [],
      do: [clock],
      else: [clock, OrderedObject.new(name: "world", capability: "world", operations: ops)]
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
    |> OrderedObject.new()
  end

  defp entity(name, components, strict) do
    props =
      for c <- components do
        fields = for col <- c.columns, do: OrderedObject.new(key: col.name, shape: column(col))

        OrderedObject.new(
          name: c.name,
          shape: %{"optional" => %{"map" => fields}},
          readOnly: true,
          getCost: cost(Builtins.property_cost()),
          setCost: cost(0)
        )
      end

    kind = [name: name, props: props, parentKinds: [@atom]]

    if strict do
      OrderedObject.new(kind)
    else
      cost = cost(Builtins.element_cost())

      elements =
        OrderedObject.new(
          shape: %{"object" => @entity},
          countCost: cost,
          atCost: cost,
          findCost: cost
        )

      OrderedObject.new(kind ++ [elements: elements])
    end
  end

  defp column(%{type: :eid}), do: %{"optional" => %{"object" => @entity}}

  defp column(%{type: type, optional: nullable}) do
    shape =
      case type do
        t when t in [:int, :float] -> "number"
        :boolean -> "boolean"
        :array -> %{"list" => "value"}
        :json -> "value"
        _ -> "text"
      end

    if nullable, do: %{"optional" => shape}, else: shape
  end

  defp json(%OrderedObject{values: fields}),
    do: [
      "{",
      Enum.map_intersperse(fields, ",", fn {k, v} -> [json(to_string(k)), ":", json(v)] end),
      "}"
    ]

  defp json(m) when is_map(m) and map_size(m) == 1, do: json(OrderedObject.new(Map.to_list(m)))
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
