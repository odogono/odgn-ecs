defmodule OdgnEcs.Column do
  @moduledoc """
  One column of a component: a property every entity with the component has.
  `optional: false` means it must have a value, from the data or `default`.
  `index: true` makes queries on it fast; an `:eid` column (a Reference to
  another entity) is always indexed.

  `case_insensitive: true` makes a text column compare ignoring case, in
  queries and for `unique`.

  An `:eid` column must hold an entity that exists. `on_delete` says what
  deleting that entity does: `:restrict` (the default) refuses, `:nullify`
  empties the column, and `:cascade` deletes the entity holding it too.
  """
  defstruct name: nil,
            type: :string,
            optional: true,
            unique: false,
            default: nil,
            index: false,
            case_insensitive: false,
            on_delete: :restrict

  @type type ::
          :string
          | :email
          | :enum
          | :datetime
          | :date
          | :time
          | :timestamp
          | :int
          | :float
          | :boolean
          | :eid
          | :json
          | :array

  @type t :: %__MODULE__{
          name: String.t(),
          type: type(),
          optional: boolean(),
          unique: boolean(),
          default: term(),
          index: boolean(),
          case_insensitive: boolean(),
          on_delete: :restrict | :nullify | :cascade
        }

  @types ~w(string email enum datetime date time timestamp int float boolean eid json array)a
  @on_delete ~w(restrict nullify cascade)a

  @doc "The column types, as atoms."
  def types, do: @types

  @doc "What deleting a referenced entity can do, as atoms."
  def on_delete, do: @on_delete
end

defmodule OdgnEcs.Component do
  @moduledoc """
  A component definition: a name and its columns. How a storage backend
  holds it is the backend's own (`OdgnEcs.Store`).

  `play_state` marks a component that play changes, such as whether a door
  is open; a Migration treats it differently from static components.
  `buildable` marks one a player may compose a new entity from, as a
  builder does in mua.
  """
  alias OdgnEcs.{Column, Error}

  defstruct name: nil, columns: [], play_state: false, buildable: false

  @type t :: %__MODULE__{
          name: String.t(),
          columns: [Column.t()],
          play_state: boolean(),
          buildable: boolean()
        }

  @reserved ~w(id eid)
  @time_now ~w(current_timestamp current_date current_time)
  @max_safe_int 9_007_199_254_740_991
  @min_safe_int -9_007_199_254_740_991

  @doc false
  def safe_int_range, do: {@min_safe_int, @max_safe_int}

  @doc "Checks a definition before it is stored."
  def validate(%__MODULE__{name: name, columns: columns}) do
    names = Enum.map(columns, & &1.name)

    cond do
      not identifier?(name) ->
        {:error, Error.new(:invalid_component, "Component name '#{name}' is not an identifier.")}

      bad = Enum.find(columns, &(&1.name in @reserved)) ->
        {:error,
         Error.new(
           :reserved_column,
           "Component '#{name}' cannot define reserved column '#{bad.name}'."
         )}

      bad = Enum.find(columns, &(not identifier?(&1.name))) ->
        {:error,
         Error.new(
           :invalid_component,
           "Component '#{name}' column '#{bad.name}' is not an identifier."
         )}

      bad = Enum.find(columns, &(&1.type not in Column.types())) ->
        {:error,
         Error.new(
           :invalid_component,
           "Component '#{name}' column '#{bad.name}' has unknown type '#{bad.type}'."
         )}

      bad = Enum.find(columns, &(&1.on_delete not in Column.on_delete())) ->
        {:error,
         Error.new(
           :invalid_component,
           "Component '#{name}' column '#{bad.name}' has unknown on_delete '#{inspect(bad.on_delete)}'."
         )}

      length(Enum.uniq(names)) != length(names) ->
        {:error, Error.new(:invalid_component, "Component '#{name}' defines a column twice.")}

      true ->
        :ok
    end
  end

  defp identifier?(s), do: is_binary(s) and Regex.match?(~r/^[A-Za-z_][A-Za-z0-9_]*$/, s)

  @doc """
  How the table of `existing` changes to hold `new`: `{:ok, changes}`, each
  `{:add, column}`, `{:drop, name}`, `{:fill, column}` (a column whose empty
  values take its default) or `:rebuild` (the component is made again, for a
  change to `unique` or `case_insensitive`), or
  `{:error, reason}` for a change the data can't follow. Compatible: adding a column that is optional or has a default,
  removing one, making one optional, changing a default, `index` or
  `on_delete`, changing `unique` or `case_insensitive` where the data allows,
  and flipping `play_state` or `buildable`. Incompatible: changing a column's type, adding a
  unique column, and making one required with no default.
  """
  def changes(%__MODULE__{columns: old}, %__MODULE__{name: name, columns: new}) do
    old_by = Map.new(old, &{&1.name, &1})
    new_names = MapSet.new(new, & &1.name)

    new
    |> Enum.reduce_while({:ok, []}, fn col, {:ok, acc} ->
      case {Map.get(old_by, col.name), col} do
        {nil, %Column{unique: true}} ->
          {:halt, {:error, "Component '#{name}' can't add unique column '#{col.name}'."}}

        {nil, %Column{optional: false, default: nil}} ->
          {:halt,
           {:error,
            "Component '#{name}' can't add required column '#{col.name}' with no default."}}

        {nil, _} ->
          {:cont, {:ok, [{:add, col} | acc]}}

        {%Column{type: t}, %Column{type: t2}} when t != t2 ->
          {:halt,
           {:error,
            "Component '#{name}' column '#{col.name}' can't change type from #{t} to #{t2}."}}

        {%Column{optional: true}, %Column{optional: false, default: nil}} ->
          {:halt,
           {:error,
            "Component '#{name}' column '#{col.name}' can't become required with no default."}}

        {old_col, _} ->
          acc = if old_col.optional and not col.optional, do: [{:fill, col} | acc], else: acc

          if old_col.unique != col.unique or old_col.case_insensitive != col.case_insensitive,
            do: {:cont, {:ok, [:rebuild | acc]}},
            else: {:cont, {:ok, acc}}
      end
    end)
    |> case do
      {:ok, acc} ->
        dropped = for c <- old, not MapSet.member?(new_names, c.name), do: {:drop, c.name}
        {:ok, Enum.reverse(acc) ++ dropped}

      error ->
        error
    end
  end

  @doc """
  A column's default, checked as a value of the column: `{:ok, value}`,
  `nil` when it has none. A time default is resolved now.
  """
  def default_value(%__MODULE__{name: name}, %Column{} = col),
    do: check_value(name, %{col | optional: true}, default(col))

  @doc """
  The component's values for `data`, in column order: defaults filled in and
  every value checked against its column. The values are ECS values, as a
  storage backend receives them: booleans, numbers (floats as floats),
  strings, and JSON terms for `:json` and `:array`.
  """
  def check(%__MODULE__{name: name} = c, data) when is_map(data) do
    known = MapSet.new(c.columns, & &1.name)

    case Enum.find(Map.keys(data), &(not MapSet.member?(known, &1))) do
      nil ->
        Enum.reduce_while(c.columns, {:ok, []}, fn col, {:ok, acc} ->
          case check_value(name, col, Map.get(data, col.name, default(col))) do
            {:ok, v} -> {:cont, {:ok, [v | acc]}}
            error -> {:halt, error}
          end
        end)
        |> case do
          {:ok, values} -> {:ok, Enum.reverse(values)}
          error -> error
        end

      prop ->
        {:error, Error.new(:unknown_property, "Component '#{name}' has no property '#{prop}'.")}
    end
  end

  def check(%__MODULE__{name: name}, _),
    do: {:error, Error.new(:invalid_value, "Component '#{name}' data must be a map.")}

  @doc "The component's data with defaults filled in, as it would be read back."
  def normalise(%__MODULE__{} = c, data) do
    with {:ok, values} <- check(c, data) do
      {:ok,
       c.columns
       |> Enum.zip(values)
       |> Map.new(fn {col, v} -> {col.name, read_back(col.type, v)} end)}
    end
  end

  @doc false
  def same_values?(%__MODULE__{columns: columns}, data, values) do
    Enum.zip(columns, values)
    |> Enum.all?(fn {col, value} ->
      actual = Map.get(data, col.name)

      cond do
        col.case_insensitive and is_binary(value) and is_binary(actual) ->
          String.downcase(actual, :ascii) == String.downcase(value, :ascii)

        col.type in [:json, :array] ->
          actual === read_back(col.type, value)

        true ->
          actual == value
      end
    end)
  end

  # JSON values read back as JSON decodes them, with string keys
  defp read_back(t, v) when t in [:json, :array] and not is_nil(v),
    do: v |> JSON.encode!() |> JSON.decode!()

  defp read_back(_, v), do: v

  defp default(%Column{default: d}) when d in @time_now, do: now(d)
  defp default(%Column{default: d}), do: d

  defp now("current_timestamp"), do: DateTime.utc_now() |> DateTime.to_iso8601()
  defp now("current_date"), do: Date.utc_today() |> Date.to_iso8601()
  defp now("current_time"), do: Time.utc_now() |> Time.to_iso8601()

  @doc false
  def check_value(name, %Column{optional: false} = col, nil),
    do:
      {:error, Error.new(:missing_value, "Component '#{name}' needs a value for '#{col.name}'.")}

  def check_value(_name, _col, nil), do: {:ok, nil}

  def check_value(name, %Column{type: type} = col, v) do
    case {type, v} do
      {t, v}
      when t in [:int, :eid] and is_integer(v) and v >= @min_safe_int and v <= @max_safe_int ->
        {:ok, v}

      {t, v}
      when t in [:int, :eid] and is_float(v) and trunc(v) == v and abs(v) <= @max_safe_int ->
        {:ok, trunc(v)}

      {:float, v} when is_number(v) ->
        try do
          {:ok, v / 1}
        rescue
          ArithmeticError -> invalid_value(name, col, v)
        end

      {:boolean, v} when is_boolean(v) ->
        {:ok, v}

      {:json, v} ->
        if safe_json?(v), do: {:ok, v}, else: invalid_value(name, col, v)

      {:array, v} when is_list(v) ->
        if safe_json?(v), do: {:ok, v}, else: invalid_value(name, col, v)

      {t, v}
      when t in [:string, :email, :enum, :datetime, :date, :time, :timestamp] and is_binary(v) ->
        {:ok, v}

      _ ->
        invalid_value(name, col, v)
    end
  end

  defp invalid_value(name, col, v),
    do:
      {:error,
       Error.new(
         :invalid_value,
         "Component '#{name}' '#{col.name}' must be #{col.type}, not #{inspect(v)}."
       )}

  defp safe_json?(v) when is_integer(v), do: v >= @min_safe_int and v <= @max_safe_int
  defp safe_json?(v) when is_float(v), do: trunc(v) != v or abs(v) <= @max_safe_int
  defp safe_json?(v) when is_list(v), do: Enum.all?(v, &safe_json?/1)
  defp safe_json?(v) when is_map(v), do: Enum.all?(Map.values(v), &safe_json?/1)
  defp safe_json?(_), do: true

  @doc false
  def to_json(%__MODULE__{columns: columns, play_state: play_state, buildable: buildable}) do
    columns
    |> Enum.map(fn c ->
      %{
        "name" => c.name,
        "type" => Atom.to_string(c.type),
        "optional" => c.optional,
        "unique" => c.unique,
        "default" => c.default,
        "index" => c.index,
        "case_insensitive" => c.case_insensitive,
        "on_delete" => Atom.to_string(c.on_delete)
      }
    end)
    |> then(&%{"columns" => &1, "play_state" => play_state, "buildable" => buildable})
    |> JSON.encode!()
  end

  @doc false
  def from_json(name, json) do
    # Definitions stored before `play_state` are a bare list of columns, and
    # those stored before `buildable` don't say
    {stored, play_state, buildable} =
      case JSON.decode!(json) do
        %{"columns" => columns} = d -> {columns, d["play_state"] == true, d["buildable"] == true}
        columns when is_list(columns) -> {columns, false, false}
      end

    columns =
      for c <- stored do
        %Column{
          name: c["name"],
          type: String.to_existing_atom(c["type"]),
          optional: c["optional"],
          unique: c["unique"],
          default: c["default"],
          index: c["index"] == true,
          case_insensitive: c["case_insensitive"] == true,
          on_delete: String.to_existing_atom(c["on_delete"] || "restrict")
        }
      end

    %__MODULE__{name: name, columns: columns, play_state: play_state, buildable: buildable}
  end

  @doc "JSON with object keys sorted, so key order never counts as a change."
  def stable_json(value), do: value |> sorted() |> IO.iodata_to_binary()

  defp sorted(map) when is_map(map) do
    pairs =
      map
      |> Enum.sort_by(&elem(&1, 0))
      |> Enum.map(fn {k, v} -> [JSON.encode!(to_string(k)), ":", sorted(v)] end)
      |> Enum.intersperse(",")

    ["{", pairs, "}"]
  end

  defp sorted(list) when is_list(list),
    do: ["[", list |> Enum.map(&sorted/1) |> Enum.intersperse(","), "]"]

  defp sorted(v), do: JSON.encode!(v)
end
