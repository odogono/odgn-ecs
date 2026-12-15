defmodule OdgnEcs.SQLite.Format do
  @moduledoc """
  SQLite storage format inspection and marking (ADR 0002, `spec/storage.md`).
  """

  alias Exqlite.Sqlite3
  alias OdgnEcs.{Error, Format, SQL}

  @format_2_schema """
  CREATE TABLE IF NOT EXISTS ecs_world_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS ecs_host_collections (
    name TEXT PRIMARY KEY,
    key_type TEXT NOT NULL CHECK (key_type IN ('string', 'int'))
  );
  CREATE TABLE IF NOT EXISTS ecs_host_items_string (
    collection TEXT NOT NULL REFERENCES ecs_host_collections (name) ON DELETE CASCADE,
    key TEXT NOT NULL,
    value TEXT NOT NULL,
    PRIMARY KEY (collection, key)
  );
  CREATE TABLE IF NOT EXISTS ecs_host_items_int (
    collection TEXT NOT NULL REFERENCES ecs_host_collections (name) ON DELETE CASCADE,
    key INTEGER NOT NULL,
    value TEXT NOT NULL,
    PRIMARY KEY (collection, key)
  );
  """

  @doc "SQL statements for the tables introduced in format 2."
  @spec format_2_schema() :: String.t()
  def format_2_schema, do: @format_2_schema

  @doc """
  Reads the format of the World file at `path` over a read-only connection,
  without writing to it. A file that doesn't exist is a new World.
  """
  @spec read(String.t()) :: {:ok, Format.t()} | {:error, Error.t()}
  def read(":memory:"), do: {:ok, new()}

  def read(path) do
    if File.exists?(path) do
      case Sqlite3.open(path, mode: :readonly) do
        {:ok, conn} ->
          try do
            {:ok, of_conn(conn)}
          rescue
            e in Error -> {:error, e}
          after
            Sqlite3.close(conn)
          end

        {:error, reason} ->
          {:error, Error.new(:sqlite, "Cannot open #{path}: #{inspect(reason)}")}
      end
    else
      {:ok, new()}
    end
  end

  @doc "The format of the database over `conn`."
  @spec of_conn(Sqlite3.db()) :: Format.t()
  def of_conn(conn) do
    current = Format.current()

    case marker(conn) do
      0 ->
        if holds_world?(conn),
          do: %{format: 1, marked: false, status: :older, supported: current},
          else: new()

      n when n < 0 ->
        %{format: nil, marked: true, status: :invalid, supported: current}

      n ->
        status =
          cond do
            n > current -> :newer
            n < current -> :older
            true -> :current
          end

        %{format: n, marked: true, status: status, supported: current}
    end
  end

  defp new, do: %{format: nil, marked: false, status: :new, supported: Format.current()}

  @doc "The file's marker: `PRAGMA user_version`, 0 when unmarked."
  @spec marker(Sqlite3.db()) :: integer()
  def marker(conn) do
    [n] = SQL.one!(conn, "PRAGMA user_version")
    n
  end

  defp holds_world?(conn) do
    [n] =
      SQL.one!(
        conn,
        "SELECT count(*) FROM sqlite_master WHERE type = 'table' " <>
          "AND name IN ('entities', 'ecs_components')"
      )

    n > 0
  end

  @doc """
  Returns `:ok`, or a `:newer_format` / `:invalid_format` error before
  anything is written to the file.
  """
  @spec refuse_newer(Sqlite3.db()) :: :ok | {:error, Error.t()}
  def refuse_newer(conn) do
    current = Format.current()

    case marker(conn) do
      n when n > current ->
        {:error, Format.newer_format(n)}

      n when n < 0 ->
        {:error,
         Error.new(
           :invalid_format,
           "The World file's format marker is #{n}, which names no format. It was left unchanged."
         )}

      _ ->
        :ok
    end
  rescue
    e in Error -> {:error, e}
  end

  @doc "Sets `PRAGMA user_version` to the current format if it is below it."
  @spec mark(Sqlite3.db()) :: :ok
  def mark(conn) do
    current = Format.current()

    if marker(conn) < current,
      do: SQL.exec!(conn, "PRAGMA user_version = #{current}"),
      else: :ok
  end
end
