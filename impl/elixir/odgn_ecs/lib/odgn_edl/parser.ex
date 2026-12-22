defmodule OdgnEdl.Parser do
  @moduledoc false
  # The EDL grammar, ported rule by rule from impl/ts/ecs/src/edl/edl.peggy.

  import NimbleParsec

  alias OdgnEdl.{Atom, Column, ComponentDef, Entity, Include, Override, Ref}

  mark = &post_traverse(&1, :record_offset)

  # -- Whitespace and comments ------------------------------------------------

  comment = string("#") |> utf8_string([not: ?\n], min: 0)

  # `_`: any whitespace, including newlines and comments
  ws = ignore(repeat(choice([ascii_string([?\s, ?\t, ?\r, ?\n], min: 1), comment]))) |> then(mark)

  # `__`: at least one space on the same line
  sp = ignore(times(choice([ascii_string([?\s, ?\t], min: 1), comment]), min: 1)) |> then(mark)

  # -- Names and strings ------------------------------------------------------

  identifier =
    ascii_string([?A..?Z, ?a..?z, ?_], 1)
    |> ascii_string([?A..?Z, ?a..?z, ?0..?9, ?_], min: 0)
    |> then(mark)
    |> reduce({Enum, :join, []})

  escapes = [
    {~S(\n), ?\n},
    {~S(\r), ?\r},
    {~S(\t), ?\t},
    {~S(\\), ?\\}
  ]

  quoted = fn quote ->
    escape_choices =
      [string("\\" <> <<quote>>) |> replace(quote)] ++
        Enum.map(escapes, fn {s, c} -> string(s) |> replace(c) end)

    ignore(string(<<quote>>))
    |> then(mark)
    |> repeat(choice(escape_choices ++ [utf8_char(not: quote, not: ?\\)]) |> then(mark))
    |> ignore(string(<<quote>>))
    |> then(mark)
    |> reduce({List, :to_string, []})
  end

  string_lit = choice([quoted.(?"), quoted.(?')])
  # Wrap each occurrence before converting blocks to maps. Public parse/1
  # keeps the original structs with no source metadata.
  name = choice([string_lit, identifier]) |> pre_traverse(:located)
  key = identifier |> pre_traverse(:located)

  # -- Values -----------------------------------------------------------------

  int_lit =
    optional(string("-") |> then(mark))
    |> ascii_string([?0..?9], min: 1)
    |> then(mark)
    |> reduce({Enum, :join, []})
    |> map({String, :to_integer, []})

  float_lit =
    optional(string("-") |> then(mark))
    |> ascii_string([?0..?9], min: 1)
    |> then(mark)
    |> string(".")
    |> then(mark)
    |> ascii_string([?0..?9], min: 1)
    |> then(mark)
    |> reduce({Enum, :join, []})
    |> map({String, :to_float, []})

  reference =
    ignore(string("$"))
    |> then(mark)
    |> concat(identifier)
    |> repeat(
      ignore(string("."))
      |> then(mark)
      |> choice([
        identifier,
        ascii_string([?0..?9], min: 1) |> then(mark) |> map({String, :to_integer, []})
      ])
    )
    |> reduce({__MODULE__, :to_ref, []})
    |> pre_traverse(:locate_ref)

  # Commas between elements are optional, and a trailing one is allowed
  sep = ws |> optional(ignore(string(",")) |> then(mark)) |> concat(ws)

  array =
    ignore(string("["))
    |> then(mark)
    |> concat(ws)
    |> repeat(parsec(:value) |> concat(sep))
    |> ignore(string("]"))
    |> then(mark)
    |> wrap()

  pair =
    choice([string_lit, identifier])
    |> concat(ws)
    |> ignore(string(":"))
    |> then(mark)
    |> concat(ws)
    |> parsec(:value)

  object =
    ignore(string("{"))
    |> then(mark)
    |> concat(ws)
    |> repeat(wrap(pair) |> concat(sep))
    |> ignore(string("}"))
    |> then(mark)
    |> reduce({__MODULE__, :to_map, []})

  defcombinatorp(
    :value,
    choice([
      object,
      reference,
      array,
      string_lit,
      string("true") |> then(mark) |> replace(true),
      string("false") |> then(mark) |> replace(false),
      string("null") |> then(mark) |> replace(nil),
      float_lit,
      int_lit
    ])
  )

  # -- Atoms and entities -----------------------------------------------------

  property =
    key |> concat(ws) |> ignore(string(":")) |> then(mark) |> concat(ws) |> parsec(:value)

  component =
    key
    |> concat(ws)
    |> ignore(string("{"))
    |> then(mark)
    |> concat(ws)
    |> repeat(wrap(property) |> concat(ws))
    |> ignore(string("}"))
    |> then(mark)
    |> wrap()

  components =
    ignore(string("{"))
    |> then(mark)
    |> concat(ws)
    |> repeat(component |> concat(ws))
    |> ignore(string("}"))
    |> then(mark)
    |> tag(:blocks)

  extends =
    ws
    |> ignore(string(":"))
    |> then(mark)
    |> concat(ws)
    |> concat(name)
    |> repeat(ws |> concat(name))
    |> tag(:extends)

  atom_def =
    ignore(string("atom"))
    |> then(mark)
    |> concat(sp)
    |> unwrap_and_tag(name, :name)
    |> optional(extends)
    |> concat(ws)
    |> concat(components)
    |> reduce({__MODULE__, :to_node, [Atom]})

  was = sp |> ignore(string("was")) |> then(mark) |> concat(sp) |> unwrap_and_tag(name, :was)

  entity_def =
    ignore(string("entity"))
    |> then(mark)
    |> choice([
      sp |> unwrap_and_tag(name, :name) |> optional(was) |> optional(extends),
      empty()
    ])
    |> concat(ws)
    |> concat(components)
    |> reduce({__MODULE__, :to_node, [Entity]})
    |> pre_traverse(:locate_anonymous)

  override_def =
    ignore(string("override"))
    |> then(mark)
    |> concat(sp)
    |> unwrap_and_tag(name, :name)
    |> concat(ws)
    |> concat(components)
    |> reduce({__MODULE__, :to_node, [Override]})

  include_def =
    ignore(string("include"))
    |> then(mark)
    |> concat(sp)
    |> unwrap_and_tag(string_lit, :path)
    |> reduce({__MODULE__, :to_node, [Include]})
    |> pre_traverse(:locate_ref)

  # -- Component definitions --------------------------------------------------

  json_column =
    identifier
    |> concat(ws)
    |> ignore(string(":"))
    |> then(mark)
    |> concat(ws)
    |> string("json")
    |> then(mark)
    |> concat(ws)
    |> ignore(string("default"))
    |> then(mark)
    |> concat(ws)
    |> choice([object, array])
    |> reduce({__MODULE__, :to_json_column, []})

  column =
    identifier
    |> concat(ws)
    |> ignore(string(":"))
    |> then(mark)
    |> concat(ws)
    |> concat(identifier)
    |> utf8_string([not: ?\n, not: ?\r, not: ?}], min: 0)
    |> then(mark)
    |> reduce({__MODULE__, :to_column, []})

  component_def =
    ignore(string("def"))
    |> then(mark)
    |> concat(sp)
    |> concat(identifier)
    |> concat(ws)
    |> ignore(string("{"))
    |> then(mark)
    |> concat(ws)
    |> repeat(choice([json_column, column]) |> concat(ws))
    |> ignore(string("}"))
    |> then(mark)
    |> reduce({__MODULE__, :to_component_def, []})

  defparsec(
    :edl,
    ws
    |> repeat(
      choice([include_def, atom_def, entity_def, override_def, component_def])
      |> concat(ws)
    )
    |> eos()
  )

  # -- Builders ---------------------------------------------------------------

  # Track the furthest byte offset reached across backtracking branches so
  # syntax errors point to the first unacceptable character (matching Peggy).
  defp record_offset(rest, acc, %{furthest: ref} = ctx, _line, offset) do
    if offset > :atomics.get(ref, 1), do: :atomics.put(ref, 1, offset)
    {rest, acc, ctx}
  end

  defp record_offset(rest, acc, ctx, _line, _offset), do: {rest, acc, ctx}

  @doc false
  def to_ref([name | path]), do: %Ref{name: name, path: path}

  @doc false
  def to_map(pairs), do: Map.new(pairs, fn [k, v] -> {k, v} end)

  defp location(%{source: text, file: file}, {line, start}, offset) do
    column = binary_part(text, start, offset - start) |> String.to_charlist() |> length()
    %{source: file, line: line, column: column + 1}
  end

  defp location(_, _, _), do: nil

  defp located(rest, [value], ctx, line, offset),
    do: {rest, [{value, location(ctx, line, offset)}], ctx}

  defp locate_ref(rest, [ref], ctx, line, offset),
    do: {rest, [%{ref | location: location(ctx, line, offset)}], ctx}

  defp locate_anonymous(rest, [%Entity{name: nil} = e], ctx, line, offset)
       when is_map_key(ctx, :source),
       do: {rest, [%{e | meta: %{e.meta | location: location(ctx, line, offset)}}], ctx}

  defp locate_anonymous(rest, [%Entity{name: nil} = e], ctx, _, _),
    do: {rest, [%{e | meta: nil}], ctx}

  defp locate_anonymous(rest, acc, ctx, _, _), do: {rest, acc, ctx}

  @doc false
  def to_node(fields, Include), do: struct(Include, fields)

  def to_node(fields, kind) do
    {name, location} = Keyword.get(fields, :name, {nil, nil})
    {bases, positions} = Enum.unzip(Keyword.get(fields, :extends, []))
    blocks = fields[:blocks]

    components =
      Map.new(blocks, fn [{c, _} | props] ->
        {c, Map.new(props, fn [{p, _}, v] -> {p, v} end)}
      end)

    meta =
      if location || is_nil(name), do: %{location: location, bases: positions, blocks: blocks}

    {was, _} = Keyword.get(fields, :was, {nil, nil})
    struct(kind, name: name, components: components, extends: bases, was: was, meta: meta)
  end

  @doc false
  def to_json_column([name, type, default]), do: %Column{name: name, type: type, default: default}

  @doc false
  def to_column([name, type, rest]) do
    rest |> strip_comment() |> String.split() |> flags(%Column{name: name, type: type})
  end

  @doc false
  def to_component_def([name | columns]), do: %ComponentDef{name: name, columns: columns}

  defp flags([], col), do: col
  defp flags(["not", "null" | rest], col), do: flags(rest, %{col | optional: false})
  defp flags(["null" | rest], col), do: flags(rest, col)
  defp flags(["is_unique" | rest], col), do: flags(rest, %{col | unique: true})
  defp flags(["default"], col), do: col

  defp flags(["default" | value], col),
    do: %{col | default: default(col.type, Enum.join(value, " "))}

  defp flags([_ | rest], col), do: flags(rest, col)

  defp default("json", value) do
    case JSON.decode(value) do
      {:ok, decoded} -> decoded
      {:error, _} -> value
    end
  end

  defp default(_type, value), do: value

  @doc "Cuts a line at its first `#` outside double quotes."
  def strip_comment(line), do: strip_comment(line, false, "")

  defp strip_comment(<<>>, _q, acc), do: acc
  defp strip_comment(<<"\\\"", rest::binary>>, q, acc), do: strip_comment(rest, q, acc <> "\\\"")
  defp strip_comment(<<?", rest::binary>>, q, acc), do: strip_comment(rest, not q, acc <> "\"")
  defp strip_comment(<<?#, _::binary>>, false, acc), do: acc

  defp strip_comment(<<c::utf8, rest::binary>>, q, acc),
    do: strip_comment(rest, q, acc <> <<c::utf8>>)
end
