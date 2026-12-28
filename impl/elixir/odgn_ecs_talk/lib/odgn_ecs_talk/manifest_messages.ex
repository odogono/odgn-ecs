defmodule OdgnEcsTalk.ManifestMessages do
  @moduledoc false

  alias Jason.OrderedObject
  alias OdgnEcsTalk.Builtins
  @receivers [Builtins.atom(), Builtins.entity()]

  # NorthTalk 1.0-rc.6 selectors, as checked by validMessageSelector in TypeScript.
  @reserved ~w(after catch else end finally for function given if match offer on repeat then try until when where while add ask delete divide exit let multiply pass put replace return send set subtract tell throw veto wait and be from in into is not of or the to false it me nothing true)
  @kinds ~w(any value nothing boolean number quantity text bytes list map range path instant pattern function object) ++
           ["civil date"]

  @currencies ~w(USD EUR GBP JPY CHF CNY CAD AUD INR SEK)
  @units ~w(mg g kg lb oz mm cm m km inch ft yd mi mL L ms s min hr day week month year degC degF Hz kHz cent semitone octave bar beat) ++
           @currencies
  @unit_kinds [
                "mass",
                "length",
                "volume",
                "exact duration",
                "calendar duration",
                "temperature difference",
                "frequency",
                "pitch interval",
                "bar",
                "beat"
              ] ++ @currencies

  def parse(messages) when is_list(messages) do
    {parsed, errors, _} =
      Enum.reduce(Enum.with_index(messages), {[], [], MapSet.new()}, fn {message, i},
                                                                        {parsed, errors, seen} ->
        name = if is_map(message), do: message["name"]

        errors =
          if text?(name) and MapSet.member?(seen, name),
            do: ["Duplicate selector '#{name}'" | errors],
            else: errors

        seen = MapSet.put(seen, name)

        case parse_message(message, i) do
          {:ok, m} -> {[m | parsed], errors, seen}
          {:error, msg} -> {parsed, [msg | errors], seen}
        end
      end)

    {Enum.sort_by(parsed, & &1[:name]), Enum.reverse(errors)}
  end

  def parse(_), do: {[], ["Expected a list of messages"]}

  defp parse_message(%{"name" => name} = m, i) when is_binary(name) do
    args = Map.get(m, "args", [])
    receivers = Map.get(m, "receivers", [])
    description = Map.get(m, "description", "")
    examples = Map.get(m, "examples", [])

    cond do
      not text?(name) or Map.keys(m) -- ~w(name args receivers description examples) != [] ->
        {:error, "Invalid message at index #{i}"}

      not is_list(args) or not selector?(name, length(args)) ->
        {:error, "Invalid selector or arguments for '#{name}'"}

      not is_list(receivers) or not Enum.all?(receivers, &(&1 in @receivers)) or
          Enum.uniq(receivers) != receivers ->
        {:error, "Invalid receiver kinds for '#{name}'"}

      not text?(description) or not is_list(examples) or not Enum.all?(examples, &text?/1) ->
        {:error, "Invalid documentation for '#{name}'"}

      true ->
        fields = [name: name, args: Enum.map(args, &shape/1), receivers: receivers]
        fields = if description == "", do: fields, else: fields ++ [description: description]
        {:ok, if(examples == [], do: fields, else: fields ++ [examples: examples])}
    end
  catch
    :invalid_shape -> {:error, "Invalid argument Shape for '#{name}'"}
  end

  defp parse_message(_, i), do: {:error, "Invalid message at index #{i}"}

  defp text?(v), do: is_binary(v) and String.valid?(v)

  defp selector?(selector, arity) do
    [name | rest] = String.split(selector, ":")

    word?(name) and name not in @reserved and name != "all" and
      (rest == [] or
         (arity >= 2 and length(rest) == arity and List.last(rest) == "" and
            Enum.all?(Enum.drop(rest, -1), fn label ->
              word?(label) and label != "otherwise" and
                (label not in @reserved or label in ~w(from on to))
            end)))
  end

  defp word?(s), do: s != "_" and Regex.match?(~r/^[a-zA-Z_][a-zA-Z_0-9]*\z/, s)

  defp shape(s) when s in @kinds, do: s

  defp shape(%{"object" => k} = s) when map_size(s) == 1 and k in @receivers,
    do: OrderedObject.new(object: k)

  defp shape(%{"quantity" => unit} = s) when map_size(s) == 1 and unit in @units,
    do: OrderedObject.new(quantity: unit)

  defp shape(%{"unitKind" => k} = s) when map_size(s) == 1 and k in @unit_kinds,
    do: OrderedObject.new(unitKind: k)

  defp shape(%{"literal" => v} = s) when map_size(s) == 1,
    do: OrderedObject.new(literal: literal(v))

  defp shape(%{"optional" => v} = s) when map_size(s) == 1,
    do: OrderedObject.new(optional: shape(v))

  defp shape(%{"list" => v} = s) when map_size(s) == 1, do: OrderedObject.new(list: shape(v))

  defp shape(%{"oneOf" => vs} = s) when map_size(s) == 1 and is_list(vs) and vs != [],
    do: OrderedObject.new(oneOf: Enum.map(vs, &shape/1))

  defp shape(%{"map" => fields} = s) when is_list(fields) do
    open = Map.get(s, "open", false)
    unless is_boolean(open) and Map.keys(s) -- ~w(map open) == [], do: throw(:invalid_shape)
    fields = Enum.map(fields, &field/1)
    unless Enum.uniq_by(fields, & &1[:key]) == fields, do: throw(:invalid_shape)
    OrderedObject.new(if open, do: [map: fields, open: true], else: [map: fields])
  end

  defp shape(_), do: throw(:invalid_shape)

  defp literal(v) when is_binary(v) do
    if text?(v), do: NorthTalk.Value.encode(v), else: throw(:invalid_shape)
  end

  defp literal(v) when is_boolean(v), do: v

  defp literal(v) when is_number(v) and abs(v) < 9_007_199_254_740_992 and trunc(v) == v,
    do: trunc(v)

  defp literal(%{"$dec" => n} = v) when map_size(v) == 1 do
    validate_number(n)

    if not String.contains?(n, ".") and abs(String.to_integer(n)) < 9_007_199_254_740_992,
      do: throw(:invalid_shape)

    v
  end

  defp literal(%{"$quantity" => [n, unit]} = v) when map_size(v) == 1 and unit in @units do
    validate_number(n)
    v
  end

  defp literal(_), do: throw(:invalid_shape)

  # Check canonical decimal text directly so Decimal context precision cannot
  # round the input or raise before we can report a diagnostic.
  @precision 34
  @max_scale 6176
  defp validate_number(n) do
    unless is_binary(n) and byte_size(n) <= @precision + @max_scale + 2 and
             Regex.match?(~r/^-?(0|[1-9][0-9]*)(\.[0-9]+)?\z/, n),
           do: throw(:invalid_shape)

    [whole, fraction] =
      case String.split(String.trim_leading(n, "-"), ".") do
        [w] -> [w, ""]
        pair -> pair
      end

    significant = String.trim_leading(whole <> fraction, "0")

    if byte_size(significant) > @precision or byte_size(fraction) > @max_scale or
         (significant == "" and String.starts_with?(n, "-")),
       do: throw(:invalid_shape)
  end

  defp field(%{"key" => k, "shape" => v} = f) when is_binary(k) do
    optional = Map.get(f, "optional", false)

    unless text?(k) and is_boolean(optional) and Map.keys(f) -- ~w(key shape optional) == [],
      do: throw(:invalid_shape)

    OrderedObject.new(
      if optional, do: [key: k, shape: shape(v), optional: true], else: [key: k, shape: shape(v)]
    )
  end

  defp field(_), do: throw(:invalid_shape)
end
