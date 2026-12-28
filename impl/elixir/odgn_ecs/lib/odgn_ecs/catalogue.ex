defmodule OdgnEcs.Catalogue do
  @moduledoc """
  Component catalogue export and parsing (`spec/store.md#component-catalogue`).

  Exports `%OdgnEcs.Component{}` definitions to canonical UTF-8 JSON that is
  byte-identical to TypeScript's `exportCatalogue/1`, so Hosts can commit a
  catalogue file and compare it as text in their own tests.
  """

  alias OdgnEcs.{Column, Component, Error}

  @version 1
  @max_safe_int elem(Component.safe_int_range(), 1)
  @column_types Map.new(Column.types(), &{Atom.to_string(&1), &1})
  @on_delete_actions Map.new(Column.on_delete(), &{Atom.to_string(&1), &1})

  @type parsed :: %{version: pos_integer(), components: [Component.t()]}

  @doc "The catalogue format version this library writes and reads."
  @spec version() :: pos_integer()
  def version, do: @version

  @doc """
  Exports a list of `%OdgnEcs.Component{}` definitions to canonical,
  pretty-printed Component catalogue JSON.
  """
  @spec export([Component.t()]) :: {:ok, String.t()} | {:error, Error.t()}
  def export(components) when is_list(components) do
    with {:ok, normalised} <- normalise_components(components) do
      sorted = Enum.sort_by(normalised, & &1.name)
      {:ok, format_catalogue(sorted)}
    end
  end

  def export(_),
    do: {:error, Error.new(:invalid_component, "Catalogue components must be a list.")}

  @doc "Like `export/1`, raising `OdgnEcs.Error` on invalid definitions."
  @spec export!([Component.t()]) :: String.t()
  def export!(components) do
    case export(components) do
      {:ok, json} -> json
      {:error, error} -> raise error
    end
  end

  @doc """
  Parses and validates a Component catalogue JSON string into
  `%{version: version, components: components}`.
  """
  @spec parse(String.t()) :: {:ok, parsed()} | {:error, Error.t()}
  def parse(json) when is_binary(json) do
    with {:ok, decoded} <- decode_json(json),
         {:ok, version, raw_components} <- check_envelope(decoded),
         {:ok, components} <- parse_components(raw_components) do
      {:ok, %{version: version, components: components}}
    end
  end

  def parse(_),
    do: {:error, Error.new(:invalid_format, "Component catalogue input must be a JSON string.")}

  @doc "Like `parse/1`, raising `OdgnEcs.Error` on invalid input."
  @spec parse!(String.t()) :: parsed()
  def parse!(json) do
    case parse(json) do
      {:ok, parsed} -> parsed
      {:error, error} -> raise error
    end
  end

  # -- Helpers ---------------------------------------------------------------

  defp map_ok(list, fun) do
    Enum.reduce_while(list, {:ok, []}, fn item, {:ok, acc} ->
      case fun.(item) do
        {:ok, value} -> {:cont, {:ok, [value | acc]}}
        error -> {:halt, error}
      end
    end)
    |> case do
      {:ok, acc} -> {:ok, Enum.reverse(acc)}
      error -> error
    end
  end

  defp unique_by_name(components) do
    Enum.reduce_while(components, {:ok, MapSet.new()}, fn %Component{name: name}, {:ok, seen} ->
      if MapSet.member?(seen, name) do
        {:halt,
         {:error,
          Error.new(:invalid_component, "Catalogue defines component '#{name}' more than once.")}}
      else
        {:cont, {:ok, MapSet.put(seen, name)}}
      end
    end)
    |> case do
      {:ok, _seen} -> :ok
      error -> error
    end
  end

  # -- Validation & normalisation --------------------------------------------

  defp normalise_components(components) do
    with {:ok, normalised} <- map_ok(components, &normalise_component/1),
         :ok <- unique_by_name(normalised) do
      {:ok, normalised}
    end
  end

  @doc false
  def normalise_component(%Component{} = c) do
    with :ok <- require_boolean(c.play_state, "Component '#{c.name}' play_state"),
         :ok <- require_boolean(c.buildable, "Component '#{c.name}' buildable"),
         :ok <- require_list(c.columns, "Component '#{c.name}' columns"),
         {:ok, columns} <- map_ok(c.columns, &check_column_struct(c.name, &1)),
         c = %Component{c | columns: columns},
         :ok <- Component.validate(c),
         {:ok, checked_columns} <- map_ok(c.columns, &check_column_default(c.name, &1)) do
      {:ok, %Component{c | columns: checked_columns}}
    end
  end

  def normalise_component(_),
    do:
      {:error,
       Error.new(:invalid_component, "Each catalogue entry must be an OdgnEcs.Component.")}

  defp check_column_struct(comp_name, %Column{} = col) do
    with :ok <-
           require_boolean(col.optional, "Component '#{comp_name}' column '#{col.name}' optional"),
         :ok <-
           require_boolean(col.unique, "Component '#{comp_name}' column '#{col.name}' unique"),
         :ok <-
           require_boolean(col.index, "Component '#{comp_name}' column '#{col.name}' index"),
         :ok <-
           require_boolean(
             col.case_insensitive,
             "Component '#{comp_name}' column '#{col.name}' case_insensitive"
           ) do
      {:ok, col}
    end
  end

  defp check_column_struct(comp_name, _) do
    {:error,
     Error.new(
       :invalid_component,
       "Component '#{comp_name}' columns must be OdgnEcs.Column structs."
     )}
  end

  defp require_boolean(value, _label) when is_boolean(value), do: :ok

  defp require_boolean(_value, label),
    do: {:error, Error.new(:invalid_component, "#{label} must be a boolean.")}

  defp require_list(value, _label) when is_list(value), do: :ok

  defp require_list(_value, label),
    do: {:error, Error.new(:invalid_component, "#{label} must be a list.")}

  defp check_column_default(comp_name, %Column{} = col) do
    case check_default(comp_name, col, col.default) do
      {:ok, normalised} -> {:ok, %Column{col | default: normalised}}
      error -> error
    end
  end

  defp check_default(_comp_name, _col, nil), do: {:ok, nil}

  defp check_default(comp_name, %Column{type: type} = col, value) do
    # Delegate type and safe-integer checking to Component.check_value/3 without
    # resolving time defaults, then enforce strict UTF-8 and plain JSON containers.
    with {:ok, checked} <- Component.check_value(comp_name, %{col | optional: true}, value) do
      cond do
        type in [:json, :array] ->
          normalise_json_container(checked, comp_name, col, value)

        is_binary(checked) ->
          if String.valid?(checked),
            do: {:ok, checked},
            else: invalid_default(comp_name, col, value)

        is_float(checked) and checked == 0.0 ->
          {:ok, 0.0}

        true ->
          {:ok, checked}
      end
    end
  end

  defp normalise_json_container(nil, _comp, _col, _root), do: {:ok, nil}
  defp normalise_json_container(v, _comp, _col, _root) when is_boolean(v), do: {:ok, v}
  defp normalise_json_container(v, _comp, _col, _root) when is_integer(v), do: {:ok, v}

  defp normalise_json_container(v, _comp, _col, _root) when is_float(v),
    do: {:ok, if(v == 0.0, do: 0.0, else: v)}

  defp normalise_json_container(v, comp, col, root) when is_binary(v) do
    if String.valid?(v), do: {:ok, v}, else: invalid_default(comp, col, root)
  end

  defp normalise_json_container(v, comp, col, root) when is_list(v),
    do: map_ok(v, &normalise_json_container(&1, comp, col, root))

  defp normalise_json_container(%_{}, comp, col, root),
    do: invalid_default(comp, col, root)

  defp normalise_json_container(v, comp, col, root) when is_map(v) do
    Enum.reduce_while(v, {:ok, %{}}, fn {k, val}, {:ok, acc} ->
      with {:ok, key} <- json_key(k, comp, col, root),
           false <- Map.has_key?(acc, key),
           {:ok, norm} <- normalise_json_container(val, comp, col, root) do
        {:cont, {:ok, Map.put(acc, key, norm)}}
      else
        true -> {:halt, invalid_default(comp, col, root)}
        error -> {:halt, error}
      end
    end)
  end

  defp normalise_json_container(_v, comp, col, root),
    do: invalid_default(comp, col, root)

  defp json_key(k, comp, col, root) when is_binary(k) do
    if String.valid?(k), do: {:ok, k}, else: invalid_default(comp, col, root)
  end

  defp json_key(k, comp, col, root) when is_atom(k) and not is_nil(k) and not is_boolean(k) do
    s = Atom.to_string(k)
    if String.valid?(s), do: {:ok, s}, else: invalid_default(comp, col, root)
  end

  defp json_key(_k, comp, col, root), do: invalid_default(comp, col, root)

  defp invalid_default(comp_name, col, value) do
    {:error,
     Error.new(
       :invalid_value,
       "Component '#{comp_name}' '#{col.name}' default must be #{col.type}, not #{inspect(value)}."
     )}
  end

  # -- Parsing ---------------------------------------------------------------

  defp decode_json(json) do
    decoders = %{
      null: nil,
      object_start: fn _acc -> %{} end,
      object_push: fn key, val, acc ->
        if Map.has_key?(acc, key), do: throw({:duplicate_key, key}), else: Map.put(acc, key, val)
      end,
      object_finish: fn acc, old_acc -> {acc, old_acc} end
    }

    try do
      case :json.decode(json, :ok, decoders) do
        {decoded, :ok, ""} ->
          {:ok, decoded}

        {_decoded, :ok, _trailing} ->
          {:error,
           Error.new(
             :invalid_format,
             "Component catalogue is not valid JSON: trailing characters."
           )}
      end
    catch
      :throw, {:duplicate_key, key} ->
        {:error,
         Error.new(
           :invalid_format,
           "Component catalogue is not valid JSON: duplicate object key '#{key}'."
         )}

      :error, reason ->
        {:error,
         Error.new(:invalid_format, "Component catalogue is not valid JSON: #{inspect(reason)}")}
    end
  end

  defp check_envelope(root) when not is_map(root),
    do: {:error, Error.new(:invalid_format, "Component catalogue root must be a JSON object.")}

  defp check_envelope(root) do
    with {:ok, version} <- parse_version(Map.get(root, "version")) do
      cond do
        version > @version ->
          {:error,
           Error.new(
             :newer_format,
             "Component catalogue version #{version} is newer than supported version #{@version}."
           )}

        is_list(Map.get(root, "components")) ->
          {:ok, version, Map.get(root, "components")}

        true ->
          {:error,
           Error.new(:invalid_format, "Component catalogue requires a \"components\" array.")}
      end
    end
  end

  defp parse_version(v) when is_integer(v) and v >= 1 and v <= @max_safe_int, do: {:ok, v}

  defp parse_version(v) when is_float(v) and trunc(v) == v and v >= 1 and v <= @max_safe_int,
    do: {:ok, trunc(v)}

  defp parse_version(_),
    do:
      {:error,
       Error.new(:invalid_format, "Component catalogue requires a positive integer \"version\".")}

  defp parse_components(raw_components) do
    with {:ok, components} <- map_ok(raw_components, &parse_component/1),
         :ok <- unique_by_name(components) do
      {:ok, components}
    end
  end

  defp parse_component(raw) when is_map(raw) do
    with {:ok, name} <- require_string_field(raw, "name", "Catalogue component \"name\""),
         :ok <- Component.validate(%Component{name: name, columns: []}),
         {:ok, raw_cols} <-
           require_list_field(raw, "columns", "Catalogue component '#{name}' \"columns\""),
         {:ok, play_state} <-
           optional_boolean_field(
             raw,
             "play_state",
             false,
             "Catalogue component '#{name}' \"play_state\""
           ),
         {:ok, buildable} <-
           optional_boolean_field(
             raw,
             "buildable",
             false,
             "Catalogue component '#{name}' \"buildable\""
           ),
         {:ok, columns} <- map_ok(raw_cols, &parse_column(name, &1)),
         comp = %Component{
           name: name,
           columns: columns,
           play_state: play_state,
           buildable: buildable
         },
         :ok <- Component.validate(comp),
         {:ok, checked_columns} <- map_ok(comp.columns, &check_column_default(comp.name, &1)) do
      {:ok, %Component{comp | columns: checked_columns}}
    end
  end

  defp parse_component(_),
    do: {:error, Error.new(:invalid_component, "Each catalogue component must be a JSON object.")}

  defp parse_column(comp_name, raw) when is_map(raw) do
    with {:ok, name} <-
           require_string_field(raw, "name", "Catalogue component '#{comp_name}' column \"name\""),
         :ok <- check_not_reserved(comp_name, name),
         {:ok, type_str} <-
           require_string_field(
             raw,
             "type",
             "Catalogue component '#{comp_name}' column '#{name}' \"type\""
           ),
         {:ok, type} <- parse_column_type(comp_name, name, type_str),
         {:ok, optional} <-
           optional_boolean_field(
             raw,
             "optional",
             true,
             "Catalogue component '#{comp_name}' column '#{name}' \"optional\""
           ),
         {:ok, unique} <-
           optional_boolean_field(
             raw,
             "unique",
             false,
             "Catalogue component '#{comp_name}' column '#{name}' \"unique\""
           ),
         {:ok, index} <-
           optional_boolean_field(
             raw,
             "index",
             false,
             "Catalogue component '#{comp_name}' column '#{name}' \"index\""
           ),
         {:ok, case_insensitive} <-
           optional_boolean_field(
             raw,
             "case_insensitive",
             false,
             "Catalogue component '#{comp_name}' column '#{name}' \"case_insensitive\""
           ),
         {:ok, on_delete} <-
           parse_on_delete(comp_name, name, Map.get(raw, "on_delete", "restrict")) do
      {:ok,
       %Column{
         name: name,
         type: type,
         optional: optional,
         unique: unique,
         default: Map.get(raw, "default", nil),
         index: index,
         case_insensitive: case_insensitive,
         on_delete: on_delete
       }}
    end
  end

  defp parse_column(comp_name, _),
    do:
      {:error,
       Error.new(
         :invalid_component,
         "Catalogue component '#{comp_name}' column must be a JSON object."
       )}

  defp require_string_field(map, key, label) do
    case Map.get(map, key) do
      v when is_binary(v) -> {:ok, v}
      _ -> {:error, Error.new(:invalid_component, "#{label} must be a string.")}
    end
  end

  defp require_list_field(map, key, label) do
    case Map.get(map, key) do
      v when is_list(v) -> {:ok, v}
      _ -> {:error, Error.new(:invalid_component, "#{label} must be an array.")}
    end
  end

  defp optional_boolean_field(map, key, default, label) do
    case Map.fetch(map, key) do
      :error -> {:ok, default}
      {:ok, v} when is_boolean(v) -> {:ok, v}
      {:ok, _} -> {:error, Error.new(:invalid_component, "#{label} must be a boolean.")}
    end
  end

  defp check_not_reserved(comp_name, col_name) when col_name in ~w(id eid) do
    {:error,
     Error.new(
       :reserved_column,
       "Component '#{comp_name}' cannot define reserved column '#{col_name}'."
     )}
  end

  defp check_not_reserved(_comp_name, _col_name), do: :ok

  defp parse_column_type(comp_name, col_name, type_str) do
    case Map.fetch(@column_types, type_str) do
      {:ok, atom} ->
        {:ok, atom}

      :error ->
        {:error,
         Error.new(
           :invalid_component,
           "Component '#{comp_name}' column '#{col_name}' has unknown type '#{type_str}'."
         )}
    end
  end

  defp parse_on_delete(comp_name, col_name, value) when is_binary(value) do
    case Map.fetch(@on_delete_actions, value) do
      {:ok, atom} ->
        {:ok, atom}

      :error ->
        {:error,
         Error.new(
           :invalid_component,
           "Component '#{comp_name}' column '#{col_name}' has unknown on_delete '#{value}'."
         )}
    end
  end

  defp parse_on_delete(comp_name, col_name, _value) do
    {:error,
     Error.new(
       :invalid_component,
       "Catalogue component '#{comp_name}' column '#{col_name}' \"on_delete\" must be a string."
     )}
  end

  # -- Canonical JSON formatting (RFC 8785 / ECMAScript byte parity) ---------

  defp format_catalogue(components) do
    components_json =
      case components do
        [] ->
          "[]"

        list ->
          items = Enum.map_join(list, ",\n", &("    " <> format_component(&1, 2)))
          "[\n" <> items <> "\n  ]"
      end

    format_ordered_object(
      [
        {"version", Integer.to_string(@version)},
        {"components", components_json}
      ],
      0
    ) <> "\n"
  end

  defp format_component(%Component{} = c, depth) do
    columns_json =
      case c.columns do
        [] ->
          "[]"

        cols ->
          pad = String.duplicate("  ", depth + 2)
          close_pad = String.duplicate("  ", depth + 1)
          items = Enum.map_join(cols, ",\n", &(pad <> format_column(&1, depth + 2)))
          "[\n" <> items <> "\n" <> close_pad <> "]"
      end

    format_ordered_object(
      [
        {"name", encode_string(c.name)},
        {"play_state", encode_boolean(c.play_state)},
        {"buildable", encode_boolean(c.buildable)},
        {"columns", columns_json}
      ],
      depth
    )
  end

  defp format_column(%Column{} = col, depth) do
    format_ordered_object(
      [
        {"name", encode_string(col.name)},
        {"type", encode_string(Atom.to_string(col.type))},
        {"optional", encode_boolean(col.optional)},
        {"unique", encode_boolean(col.unique)},
        {"default", format_value(col.default, depth + 1)},
        {"index", encode_boolean(col.index)},
        {"case_insensitive", encode_boolean(col.case_insensitive)},
        {"on_delete", encode_string(Atom.to_string(col.on_delete))}
      ],
      depth
    )
  end

  defp format_ordered_object([], _depth), do: "{}"

  defp format_ordered_object(entries, depth) do
    pad = String.duplicate("  ", depth + 1)
    close_pad = String.duplicate("  ", depth)

    body =
      Enum.map_join(entries, ",\n", fn {k, encoded} ->
        pad <> encode_string(k) <> ": " <> encoded
      end)

    "{\n" <> body <> "\n" <> close_pad <> "}"
  end

  defp format_value(nil, _depth), do: "null"
  defp format_value(v, _depth) when is_boolean(v), do: encode_boolean(v)
  defp format_value(v, _depth) when is_number(v), do: encode_number(v)
  defp format_value(v, _depth) when is_binary(v), do: encode_string(v)

  defp format_value([], _depth), do: "[]"

  defp format_value(list, depth) when is_list(list) do
    pad = String.duplicate("  ", depth + 1)
    close_pad = String.duplicate("  ", depth)
    body = Enum.map_join(list, ",\n", &(pad <> format_value(&1, depth + 1)))
    "[\n" <> body <> "\n" <> close_pad <> "]"
  end

  defp format_value(map, _depth) when is_map(map) and map_size(map) == 0, do: "{}"

  defp format_value(map, depth) when is_map(map) do
    entries =
      map
      |> Enum.sort_by(&elem(&1, 0))
      |> Enum.map(fn {k, v} -> {k, format_value(v, depth + 1)} end)

    format_ordered_object(entries, depth)
  end

  defp encode_boolean(true), do: "true"
  defp encode_boolean(false), do: "false"

  defp encode_string(s), do: "\"" <> escape_string(s, []) <> "\""

  defp escape_string(<<>>, acc), do: acc |> Enum.reverse() |> IO.iodata_to_binary()
  defp escape_string(<<?", rest::binary>>, acc), do: escape_string(rest, ["\\\"" | acc])
  defp escape_string(<<?\\, rest::binary>>, acc), do: escape_string(rest, ["\\\\" | acc])
  defp escape_string(<<?\b, rest::binary>>, acc), do: escape_string(rest, ["\\b" | acc])
  defp escape_string(<<?\f, rest::binary>>, acc), do: escape_string(rest, ["\\f" | acc])
  defp escape_string(<<?\n, rest::binary>>, acc), do: escape_string(rest, ["\\n" | acc])
  defp escape_string(<<?\r, rest::binary>>, acc), do: escape_string(rest, ["\\r" | acc])
  defp escape_string(<<?\t, rest::binary>>, acc), do: escape_string(rest, ["\\t" | acc])

  defp escape_string(<<c, rest::binary>>, acc) when c < 0x20 do
    hex = c |> Integer.to_string(16) |> String.downcase() |> String.pad_leading(4, "0")
    escape_string(rest, ["\\u" <> hex | acc])
  end

  defp escape_string(<<c::utf8, rest::binary>>, acc),
    do: escape_string(rest, [<<c::utf8>> | acc])

  defp encode_number(n) when is_integer(n), do: Integer.to_string(n)

  defp encode_number(f) when is_float(f) do
    if f == 0.0 do
      "0"
    else
      sign = if f < 0, do: "-", else: ""
      raw = :erlang.float_to_binary(abs(f), [:short])
      {digits, exp} = parse_short_float(raw)
      sign <> format_es_float(digits, exp)
    end
  end

  defp parse_short_float(raw) do
    {mantissa, exp_offset} =
      case String.split(raw, "e") do
        [m] -> {m, 0}
        [m, e] -> {m, String.to_integer(e)}
      end

    {int_part, frac_part} =
      case String.split(mantissa, ".") do
        [i] -> {i, ""}
        [i, f] -> {i, f}
      end

    all_digits = int_part <> frac_part
    trimmed_left = String.trim_leading(all_digits, "0")
    leading_zeros = byte_size(all_digits) - byte_size(trimmed_left)
    n = byte_size(int_part) - leading_zeros - 1 + exp_offset
    digits = String.trim_trailing(trimmed_left, "0")
    {digits, n}
  end

  defp format_es_float(digits, n) do
    k = byte_size(digits)

    cond do
      n >= 0 and n < 21 ->
        if k <= n + 1 do
          digits <> String.duplicate("0", n + 1 - k)
        else
          {head, tail} = String.split_at(digits, n + 1)
          head <> "." <> tail
        end

      n < 0 and n >= -6 ->
        "0." <> String.duplicate("0", -n - 1) <> digits

      true ->
        exp_sign = if n > 0, do: "+", else: "-"
        exp_str = Integer.to_string(abs(n))

        if k == 1 do
          digits <> "e" <> exp_sign <> exp_str
        else
          {head, tail} = String.split_at(digits, 1)
          head <> "." <> tail <> "e" <> exp_sign <> exp_str
        end
    end
  end
end
