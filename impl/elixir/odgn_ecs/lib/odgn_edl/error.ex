defmodule OdgnEdl.Error do
  @moduledoc """
  An EDL error. `kind` says what went wrong; `line` and `column` say where in
  the source, when that is known. On a Composition failure, `diagnostics`
  contains each independent source error in order, including the first.
  """
  defexception [
    :kind,
    :message,
    :line,
    :column,
    :source,
    :name,
    :path,
    related: [],
    diagnostics: []
  ]

  @doc false
  def at(kind, message, location, name \\ nil, path \\ nil, related \\ []) do
    struct!(new(kind, message), Map.merge(location, %{name: name, path: path, related: related}))
  end

  @doc false
  def collect([]), do: :ok

  def collect(errors) do
    key = fn e -> {e.source, e.line, e.column, e.kind} end
    # Collectors prepend. Keep the first Entity to encounter an inherited error.
    [first | _] = ordered = errors |> Enum.reverse() |> Enum.uniq_by(key) |> Enum.sort_by(key)
    {:error, %{first | diagnostics: ordered}}
  end

  @type kind ::
          :syntax
          | :command
          | :include
          | :already_built
          | :migration_needed
          | :invalid_rename
          | :check_failed
          | :duplicate_name
          | :duplicate_definition
          | :duplicate_component
          | :duplicate_property
          | :missing_target
          | :empty_name
          | :override_conflict
          | :unknown_atom
          | :invalid_extend
          | :circular
          | :unknown_reference
          | :missing_component
          | :missing_property
          | :invalid_definition
          | :ecs

  @doc false
  def new(kind, message), do: %__MODULE__{kind: kind, message: message}

  @type t :: %__MODULE__{
          kind: kind(),
          message: String.t(),
          line: pos_integer() | nil,
          column: pos_integer() | nil,
          source: String.t() | nil,
          name: String.t() | nil,
          path: [String.t()] | nil,
          related: [map()],
          diagnostics: [t()]
        }
end
