defmodule OdgnEcs.Format do
  @moduledoc """
  The storage format of a World file (ADR 0002, `spec/storage.md`), as
  `@odgn/ecs`'s `store/format.ts` reads it.

  The format is `PRAGMA user_version`. A file whose marker is 0 is unmarked:
  it is a new World if it holds neither `entities` nor `ecs_components`, and
  format 1 otherwise.
  """

  alias OdgnEcs.{Error, SQL}
  alias Exqlite.Sqlite3

  @current 2
  @uuid_re ~r/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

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
  CREATE TABLE IF NOT EXISTS ecs_engine_receipts (
    key TEXT PRIMARY KEY,
    world_time INTEGER NOT NULL,
    result TEXT
  );
  """

  @typedoc """
  What opening a World file would do:

  - `:new`: no World yet. Opening makes one in the current format.
  - `:current`: the current format. Opening marks it, if it is unmarked.
  - `:older`: an older format. Opening upgrades it in place, so a Host may
    back it up first.
  - `:newer`: a newer format. Opening refuses it and leaves it as it is.
  - `:invalid`: a negative marker, which no format has. Opening refuses it.
  """
  @type status :: :new | :current | :older | :newer | :invalid

  @type t :: %{
          format: pos_integer() | nil,
          marked: boolean(),
          status: status(),
          supported: pos_integer()
        }

  @doc "The newest format this library reads and writes."
  @spec current() :: pos_integer()
  def current, do: @current

  @doc "SQL statements for the tables introduced in format 2."
  @spec format_2_schema() :: String.t()
  def format_2_schema, do: @format_2_schema

  @doc "Validates and normalises a World ID (canonical lowercase UUID)."
  @spec normalise_world_id(term()) :: {:ok, String.t()} | {:error, Error.t()}
  def normalise_world_id(id) when is_binary(id) do
    if Regex.match?(@uuid_re, id) do
      {:ok, String.downcase(id)}
    else
      {:error, Error.new(:invalid_value, "World ID '#{id}' is not a valid UUID.")}
    end
  end

  def normalise_world_id(other) do
    {:error, Error.new(:invalid_value, "World ID #{inspect(other)} is not a valid UUID.")}
  end

  @doc "Generates a new RFC 4122 UUIDv4 World ID."
  @spec generate_world_id() :: String.t()
  def generate_world_id do
    <<a::32, b::16, _::4, c::12, _::2, d::14, e::48>> = :crypto.strong_rand_bytes(16)

    :io_lib.format("~8.16.0b-~4.16.0b-~4.16.0b-~4.16.0b-~12.16.0b", [
      a,
      b,
      Bitwise.bor(0x4000, c),
      Bitwise.bor(0x8000, d),
      e
    ])
    |> IO.iodata_to_binary()
  end

  @doc """
  Reads the format of the World file at `path` over a read-only connection,
  without writing to it, so a Host can decide what to do (such as back the
  file up) before opening it. A file that doesn't exist is a new World.
  """
  @spec read(String.t()) :: {:ok, t()} | {:error, Error.t()}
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
  @spec of_conn(Sqlite3.db()) :: t()
  def of_conn(conn) do
    case marker(conn) do
      0 ->
        if holds_world?(conn),
          do: %{
            format: 1,
            marked: false,
            status: if(@current > 1, do: :older, else: :current),
            supported: @current
          },
          else: new()

      n when n < 0 ->
        %{format: nil, marked: true, status: :invalid, supported: @current}

      n ->
        status =
          cond do
            n > @current -> :newer
            n < @current -> :older
            true -> :current
          end

        %{format: n, marked: true, status: status, supported: @current}
    end
  end

  defp new, do: %{format: nil, marked: false, status: :new, supported: @current}

  @doc "The file's marker: `PRAGMA user_version`, 0 when unmarked."
  @spec marker(Sqlite3.db()) :: non_neg_integer()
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
  A `:newer_format` error for a file from a newer format, whose message names
  both formats, or an `:invalid_format` error for a negative marker, before
  anything is written to it. A marker that can't be read, such as in a file
  that isn't SQLite or one another connection has locked, is a `:sqlite`
  error.
  """
  @spec refuse_newer(Sqlite3.db()) :: :ok | {:error, Error.t()}
  def refuse_newer(conn) do
    case marker(conn) do
      n when n > @current ->
        {:error, newer_format(n)}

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

  @doc false
  def newer_format(format) do
    Error.new(
      :newer_format,
      "The World file is format #{format}, newer than format #{@current}, " <>
        "the newest this library knows. It was left unchanged."
    )
  end

  @doc """
  Sets `PRAGMA user_version` to the current format if it is below it. Run it
  last, inside the transaction that opens or upgrades the World, so a failed
  open or upgrade leaves the file at its previous format.
  """
  @spec mark(Sqlite3.db()) :: :ok
  def mark(conn) do
    if marker(conn) < @current,
      do: SQL.exec!(conn, "PRAGMA user_version = #{@current}"),
      else: :ok
  end
end
