defmodule OdgnEcsSqlite do
  @moduledoc """
  Optional SQLite backend (`OdgnEcs.SQLite`), SQL helpers (`OdgnEcs.SQL`), and
  World file format inspection (`OdgnEcs.SQLite.Format`) for `OdgnEcs`
  (ADR 0004).
  """

  @doc "Opens a SQLite World at `path` (including `\":memory:\"`)."
  def open(path, opts \\ []),
    do: OdgnEcs.open(path, Keyword.put_new(opts, :backend, OdgnEcs.SQLite))

  @doc "Reads the storage format of the SQLite World file at `path`."
  defdelegate storage_format(path), to: OdgnEcs.SQLite.Format, as: :read

  @doc "Returns the Exqlite connection of a SQLite-backed World."
  defdelegate conn!(world), to: OdgnEcs.SQLite
end
