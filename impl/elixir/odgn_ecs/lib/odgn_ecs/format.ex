defmodule OdgnEcs.Format do
  @moduledoc """
  The storage format version and World ID rules (ADR 0002, ADR 0004,
  `spec/storage.md`).

  Inspecting a SQLite World file's `PRAGMA user_version` requires the optional
  `odgn_ecs_sqlite` package (`OdgnEcs.SQLite.Format`).
  """

  alias OdgnEcs.Error

  @current 2
  @uuid_re ~r/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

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
  Reads the format of the World file at `path` over a read-only SQLite
  connection when `odgn_ecs_sqlite` is installed. Returns
  `{:error, %OdgnEcs.Error{kind: :unavailable_backend}}` otherwise.
  """
  @spec read(String.t()) :: {:ok, t()} | {:error, Error.t()}
  def read(path) do
    mod = OdgnEcs.SQLite.Format

    if Code.ensure_loaded?(mod) do
      apply(mod, :read, [path])
    else
      {:error,
       Error.new(
         :unavailable_backend,
         "SQLite backend is not available. Add {:odgn_ecs_sqlite, ...} to your dependencies."
       )}
    end
  end

  @doc false
  def newer_format(format) do
    Error.new(
      :newer_format,
      "The World file is format #{format}, newer than format #{@current}, " <>
        "the newest this library knows. It was left unchanged."
    )
  end
end
