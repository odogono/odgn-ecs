defmodule OdgnEcs.Condition do
  @moduledoc """
  How a query's `where` condition compares a property's value
  (`spec/store.md#queries`), for storage backends that evaluate conditions
  themselves.

  **Experimental**, as `OdgnEcs.Store` is.
  """

  alias OdgnEcs.Column

  @doc """
  Whether `actual`, a property's value, meets the condition `op` `target`.
  Values of different kinds are unequal and have no order.
  """
  @spec matches?(Column.t(), atom(), term(), term()) :: boolean()
  def matches?(col, :==, actual, target), do: equal?(col, actual, target)
  def matches?(col, :!=, actual, target), do: not equal?(col, actual, target)
  def matches?(_col, :in, nil, _list), do: false
  def matches?(col, :in, actual, list), do: Enum.any?(list, &equal?(col, actual, &1))

  def matches?(col, op, actual, target) do
    kind = kind(actual)

    if kind != nil and kind == kind(target) do
      a = fold(col, actual)
      b = fold(col, target)

      case op do
        :< -> a < b
        :<= -> a <= b
        :> -> a > b
        :>= -> a >= b
      end
    else
      false
    end
  end

  @doc "Whether `value` is of the kind a column that isn't `:json` or `:array` holds."
  @spec column_kind?(Column.t(), term()) :: boolean()
  def column_kind?(%Column{type: t}, value) when t in [:int, :eid, :float], do: is_number(value)
  def column_kind?(%Column{type: :boolean}, value), do: is_boolean(value)
  def column_kind?(%Column{type: t}, _value) when t in [:json, :array], do: false
  def column_kind?(%Column{}, value), do: is_binary(value)

  # Lists, objects and null have no order
  defp kind(v) when is_number(v), do: :number
  defp kind(v) when is_boolean(v), do: :boolean
  defp kind(v) when is_binary(v), do: :string
  defp kind(_), do: nil

  # `==` compares numbers by value, nested ones too, and never finds two
  # kinds equal
  defp equal?(col, a, b), do: fold(col, a) == fold(col, b)

  # `case_insensitive` is for text properties, not strings in JSON
  defp fold(%Column{type: t}, v) when t in [:json, :array], do: v

  defp fold(%Column{case_insensitive: true}, v) when is_binary(v),
    do: String.downcase(v, :ascii)

  defp fold(_col, v), do: v
end
