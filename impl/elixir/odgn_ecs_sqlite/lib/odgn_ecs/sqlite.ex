defmodule OdgnEcs.SQLite do
  @moduledoc """
  The SQLite storage backend: a World in one SQLite database, laid out as
  `spec/storage.md` says, so a file written here opens in `@odgn/ecs`.

  Each component is a table of its own, one typed column per property.
  References are foreign keys; `delete/2` removes `:cascade` holders itself
  while keeping the trigger for raw SQL deletes, and the change set is a
  temporary table that temporary triggers fill.

  `conn!/1` gives a World's connection, for libraries that keep tables of
  their own in the same database through `OdgnEcs.SQL`.
  """

  @behaviour OdgnEcs.Store

  alias OdgnEcs.{Column, Component, Condition, Error, Format, SQL}
  alias OdgnEcs.SQLite.Format, as: SQLiteFormat
  alias Exqlite.Sqlite3

  # Atomics slots: 1 = edl_ready (0|1), 2 = engine_ready (0|1), 3 = next_timer_id floor,
  # 4 = transaction depth
  defstruct conn: nil, flags: nil, world_id: nil

  @type t :: %__MODULE__{
          conn: Sqlite3.db(),
          flags: :atomics.atomics_ref() | nil,
          world_id: String.t() | nil
        }

  @schema """
  CREATE TABLE IF NOT EXISTS entities (eid INTEGER PRIMARY KEY);
  CREATE TABLE IF NOT EXISTS ecs_components (name TEXT PRIMARY KEY, columns TEXT NOT NULL);
  CREATE TEMP TABLE IF NOT EXISTS ecs_changes (
    name TEXT NOT NULL, eid INTEGER NOT NULL, existed INTEGER NOT NULL,
    PRIMARY KEY (name, eid));
  """

  @systems "CREATE TABLE IF NOT EXISTS ecs_systems (name TEXT PRIMARY KEY, last_run INTEGER NOT NULL)"

  @engine_schema """
  CREATE TABLE IF NOT EXISTS ecs_engine_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS ecs_engine_waiting (id INTEGER PRIMARY KEY, actor INTEGER, input TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS ecs_engine_receipts (key TEXT PRIMARY KEY, world_time INTEGER NOT NULL, result TEXT);
  CREATE TABLE IF NOT EXISTS ecs_engine_timers (
    id INTEGER PRIMARY KEY,
    owner INTEGER NOT NULL REFERENCES entities (eid) ON DELETE CASCADE,
    script TEXT NOT NULL,
    name TEXT NOT NULL,
    at INTEGER NOT NULL,
    message TEXT NOT NULL,
    args TEXT NOT NULL,
    UNIQUE (owner, script, name)
  );
  CREATE INDEX IF NOT EXISTS ecs_engine_timers_at ON ecs_engine_timers (at);
  """

  @timer_columns "id, owner, script, name, at, message, args"

  @edl_schema """
  CREATE TABLE IF NOT EXISTS edl_lineage (kind TEXT NOT NULL, name TEXT NOT NULL, bases TEXT NOT NULL, PRIMARY KEY (kind, name));
  CREATE TABLE IF NOT EXISTS edl_script_owner (kind TEXT NOT NULL, name TEXT NOT NULL, src TEXT NOT NULL, PRIMARY KEY (kind, name));
  CREATE TABLE IF NOT EXISTS edl_value (eid INTEGER NOT NULL, component TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY (eid, component));
  CREATE TABLE IF NOT EXISTS edl_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS edl_deleted_name (name TEXT PRIMARY KEY, eid INTEGER NOT NULL);
  CREATE TRIGGER IF NOT EXISTS edl_definition_deleted BEFORE DELETE ON entities BEGIN
    INSERT OR REPLACE INTO edl_deleted_name (name, eid)
    SELECT name, eid FROM "c_edl_definition" WHERE eid = OLD.eid;
  END;
  """

  # Temp trigger that clears stale entity-specific EDL rows atomically when an
  # entity ID is reused, without altering the format 1 schema in main.sqlite_master.
  @edl_reuse_trigger """
  CREATE TEMP TRIGGER IF NOT EXISTS ecs_edl_reuse_cleanup AFTER INSERT ON main.entities BEGIN
    DELETE FROM main.edl_lineage WHERE kind = 'entity' AND name = CAST(NEW.eid AS TEXT);
    DELETE FROM main.edl_script_owner WHERE kind = 'entity' AND name = CAST(NEW.eid AS TEXT);
    DELETE FROM main.edl_value WHERE eid = NEW.eid;
  END;
  """

  @doc """
  The SQLite connection of a World on this backend. Raises for a World on
  any other.
  """
  @spec conn!(OdgnEcs.t()) :: Sqlite3.db()
  def conn!(%OdgnEcs{backend: __MODULE__, state: %__MODULE__{conn: conn}}), do: conn

  def conn!(%OdgnEcs{backend: backend}),
    do: raise(ArgumentError, "The World is on #{inspect(backend)}, not SQLite.")

  @doc false
  def table(%Component{name: name}), do: table(name)
  def table(name) when is_binary(name), do: "c_" <> name

  # -- Opening ----------------------------------------------------------------

  @impl true
  def open(path, opts) do
    locking = if opts[:exclusive], do: "PRAGMA locking_mode = EXCLUSIVE; ", else: ""

    with {:ok, conn} <- open_conn(path) do
      # Check the format marker before validating world_id or writing anything,
      # matching spec/storage.md and TypeScript. The journal mode is set last.
      result =
        with :ok <- SQLiteFormat.refuse_newer(conn),
             {:ok, supplied_id} <-
               (case Keyword.get(opts, :world_id) do
                  nil -> {:ok, nil}
                  id -> Format.normalise_world_id(id)
                end),
             :ok <-
               SQL.exec(
                 conn,
                 locking <>
                   "PRAGMA foreign_keys = ON; PRAGMA recursive_triggers = ON; " <>
                   "PRAGMA synchronous = FULL"
               ),
             {:ok, world_id} <- open_world(conn, supplied_id),
             :ok <- SQL.exec(conn, "PRAGMA journal_mode = WAL"),
             do: {:ok, %__MODULE__{conn: conn, flags: init_flags(conn), world_id: world_id}}

      with {:error, _} <- result, do: Sqlite3.close(conn)
      result
    end
  end

  @edl_tables ~w(edl_meta edl_lineage edl_deleted_name edl_script_owner edl_value)
  @host_tables ~w(ecs_host_collections ecs_host_items_int ecs_host_items_string)
  @engine_tables ~w(ecs_engine_meta ecs_engine_waiting ecs_engine_receipts ecs_engine_timers)
  @standard_tables MapSet.new(
                     @edl_tables ++
                       @host_tables ++
                       @engine_tables ++
                       ~w(entities ecs_components ecs_world_meta ecs_systems ecs_meta)
                   )

  defp init_flags(conn) do
    flags = :atomics.new(4, [])

    # Seed the monotonic timer ID floor before any timer deletion so reopening
    # a World never reuses a cancelled or removed timer's id
    if table_exists?(conn, "ecs_engine_timers") do
      case SQL.one!(conn, "SELECT max(id) FROM ecs_engine_timers") do
        [n] when is_integer(n) and n > 0 -> :atomics.put(flags, 3, n)
        _ -> :ok
      end
    end

    flags
  end

  # Makes the tables, reads the definitions, ensures the World ID and marks
  # the format in one transaction
  defp open_world(conn, supplied_id) do
    try do
      SQL.exec!(conn, "SAVEPOINT odgn_ecs_open")
      SQL.exec!(conn, @schema)
      for c <- read_definitions(conn), do: SQL.exec!(conn, change_sql(c))
      if table_exists?(conn, "edl_lineage"), do: SQL.exec!(conn, @edl_reuse_trigger)
      SQL.exec!(conn, SQLiteFormat.format_2_schema())

      world_id = ensure_world_id!(conn, supplied_id)

      SQLiteFormat.mark(conn)
      SQL.exec!(conn, "RELEASE odgn_ecs_open")
      {:ok, world_id}
    rescue
      e ->
        SQL.exec(conn, "ROLLBACK TO odgn_ecs_open; RELEASE odgn_ecs_open")

        case e do
          %Error{} -> {:error, e}
          _ -> {:error, Error.new(:sqlite, Exception.message(e))}
        end
    end
  end

  defp ensure_world_id!(conn, supplied_id) do
    case SQL.one!(conn, "SELECT value FROM ecs_world_meta WHERE key = 'world_id'") do
      [raw] ->
        case Format.normalise_world_id(raw) do
          {:ok, stored} ->
            if supplied_id != nil and supplied_id != stored do
              raise Error.new(
                      :invalid_value,
                      "World already has ID '#{stored}', which differs from supplied '#{supplied_id}'."
                    )
            end

            stored

          {:error, err} ->
            raise err
        end

      nil ->
        id = supplied_id || Format.generate_world_id()
        SQL.run!(conn, "INSERT INTO ecs_world_meta (key, value) VALUES ('world_id', ?1)", [id])
        id
    end
  end

  defp open_conn(path) do
    case Sqlite3.open(path) do
      {:ok, conn} -> {:ok, conn}
      {:error, reason} -> {:error, Error.new(:sqlite, "Cannot open #{path}: #{inspect(reason)}")}
    end
  end

  @impl true
  def close(%__MODULE__{conn: conn}), do: Sqlite3.close(conn)

  @impl true
  def world_id(%__MODULE__{conn: conn, world_id: fallback}) do
    if table_exists?(conn, "ecs_world_meta") do
      case SQL.one!(conn, "SELECT value FROM ecs_world_meta WHERE key = 'world_id'") do
        [id] -> id
        nil -> fallback
      end
    else
      fallback
    end
  end

  @impl true
  def set_world_id(%__MODULE__{conn: conn}, next_id) do
    with {:ok, normalized} <- Format.normalise_world_id(next_id) do
      SQL.run!(
        conn,
        "INSERT INTO ecs_world_meta (key, value) VALUES ('world_id', ?1) " <>
          "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        [normalized]
      )

      :ok
    end
  end

  @impl true
  def in_transaction?(%__MODULE__{flags: nil}), do: false
  def in_transaction?(%__MODULE__{flags: flags}), do: :atomics.get(flags, 4) > 0

  @impl true
  def present_state(%__MODULE__{conn: conn}) do
    tables = table_names(conn)

    rows? = fn table, condition ->
      table in tables and
        SQL.one!(conn, "SELECT 1 FROM #{SQL.ident(table)} WHERE #{condition} LIMIT 1") != nil
    end

    any_rows? = fn names -> Enum.any?(names, &rows?.(&1, "1")) end

    %{
      entities: rows?.("entities", "1"),
      components: rows?.("ecs_components", "1"),
      edl: any_rows?.(@edl_tables),
      systems: rows?.("ecs_systems", "1"),
      host: any_rows?.(@host_tables),
      receipts: rows?.("ecs_engine_receipts", "1"),
      waiting: rows?.("ecs_engine_waiting", "1"),
      timers: rows?.("ecs_engine_timers", "1"),
      world_time: rows?.("ecs_engine_meta", "key = 'world_time' AND value <> '0'"),
      frame_time: rows?.("ecs_meta", "key = 'time' AND value <> '0'"),
      unknown_metadata:
        rows?.("ecs_meta", "key IS NOT 'time'") or
          rows?.("ecs_engine_meta", "key IS NOT 'world_time'") or
          rows?.("ecs_world_meta", "key IS NOT 'world_id'"),
      custom_tables: external_tables(conn, tables) != []
    }
  end

  defp table_names(conn) do
    for [name] <-
          SQL.all!(conn, "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name"),
        do: name
  end

  defp external_tables(conn, tables) do
    component_tables =
      SQL.all!(conn, "SELECT name FROM ecs_components")
      |> MapSet.new(fn [name] -> "c_" <> name end)

    Enum.reject(tables, fn name ->
      String.starts_with?(name, "sqlite_") or MapSet.member?(@standard_tables, name) or
        MapSet.member?(component_tables, name)
    end)
  end

  @impl true
  def custom_tables(%__MODULE__{conn: conn}) do
    tables = table_names(conn)
    custom = external_tables(conn, tables)
    # Elixir cannot export TypeScript Frame state without a Host mapping.
    if "ecs_meta" in tables and SQL.one!(conn, "SELECT 1 FROM ecs_meta LIMIT 1") != nil,
      do: Enum.sort(["ecs_meta" | custom]),
      else: custom
  end

  @impl true
  def read_custom_table(%__MODULE__{conn: conn}, table) do
    cols =
      SQL.all!(conn, "PRAGMA table_info(#{SQL.ident(table)})")
      |> Enum.map(fn [_cid, name | _] -> name end)

    SQL.all!(conn, "SELECT * FROM #{SQL.ident(table)}")
    |> Enum.map(fn row -> Enum.zip(cols, row) |> Map.new() end)
  end

  # -- Definitions ------------------------------------------------------------

  @impl true
  def definitions(%__MODULE__{conn: conn}), do: read_definitions(conn)

  @impl true
  def definition(%__MODULE__{conn: conn}, name) do
    case SQL.one!(conn, "SELECT columns FROM ecs_components WHERE name = ?1", [name]) do
      [json] -> read_definition(name, json)
      nil -> nil
    end
  end

  defp read_definitions(conn) do
    for [name, json] <- SQL.all!(conn, "SELECT name, columns FROM ecs_components ORDER BY name"),
        do: read_definition(name, json)
  end

  defp read_definition(name, json) do
    Component.from_json(name, json)
  rescue
    e ->
      reraise Error.new(
                :invalid_component,
                "Component '#{name}' has a stored definition that can't be read: " <>
                  Exception.message(e)
              ),
              __STACKTRACE__
  end

  @impl true
  def define(%__MODULE__{conn: conn} = state, previous, %Component{} = next, changes) do
    if previous, do: SQL.exec!(conn, drop_change_sql(previous))
    SQL.exec!(conn, drop_change_sql(next))

    result =
      try do
        in_savepoint(state, "odgn_ecs_define", fn ->
          with :ok <- define_table(state, previous, next, changes),
               :ok <- ensure_keys(state, next) do
            # Every time, so a World made before a column was indexed or
            # cascaded gets its index or trigger
            SQL.exec!(conn, index_sql(next))
            SQL.exec!(conn, cascade_sql(next))
            :ok
          end
        end)
      rescue
        e ->
          # the table is as it was, and gets its own triggers back
          if previous, do: SQL.exec!(conn, change_sql(previous))
          reraise e, __STACKTRACE__
      end

    # After any rebuild, which drops the table's triggers; on an error the
    # table is as it was, and gets its own back
    case {result, previous} do
      {:ok, _} -> SQL.exec!(conn, change_sql(next))
      {_, %Component{}} -> SQL.exec!(conn, change_sql(previous))
      _ -> :ok
    end

    result
  end

  defp define_table(%{conn: conn}, nil, %Component{name: name} = c, _changes) do
    SQL.exec!(conn, create_sql(c))

    SQL.run!(conn, "INSERT INTO ecs_components (name, columns) VALUES (?1, ?2)", [
      name,
      Component.to_json(c)
    ])
  end

  defp define_table(%{conn: conn} = state, previous, c, changes) do
    if Component.to_json(previous) == Component.to_json(c) do
      :ok
    else
      SQL.exec!(conn, drop_cascade_sql(previous))
      change_table(state, previous, c, changes)
    end
  end

  defp change_table(%{conn: conn} = state, previous, %Component{name: name} = c, changes) do
    table = SQL.ident(table(c))
    prev_by_name = Map.new(previous.columns, &{&1.name, &1})

    fills = for {:fill, col} <- changes, do: col

    drop_needs_rebuild? =
      Enum.any?(changes, fn
        {:drop, col_name} ->
          case Map.get(prev_by_name, col_name) do
            %Column{unique: true} -> true
            %Column{type: :eid} -> true
            _ -> false
          end

        _ ->
          false
      end)

    rebuild? = :rebuild in changes or Enum.any?(fills, & &1.unique) or drop_needs_rebuild?

    for change <- changes do
      case change do
        :rebuild ->
          :ok

        {:add, col} ->
          SQL.exec!(conn, "ALTER TABLE #{table} ADD COLUMN #{sql_column(col)}")
          fill(conn, table, c, col, "")

        {:fill, col} ->
          unless rebuild?, do: fill(conn, table, c, col, " WHERE #{SQL.ident(col.name)} IS NULL")

        {:drop, column} ->
          # SQLite won't drop an indexed, UNIQUE, or foreign-key column directly;
          # when rebuilding, rebuild() recreates the table without the column.
          SQL.exec!(conn, "DROP INDEX IF EXISTS #{SQL.ident("i_#{table(c)}_#{column}")}")

          unless rebuild? do
            case SQL.exec(conn, "ALTER TABLE #{table} DROP COLUMN #{SQL.ident(column)}") do
              :ok ->
                :ok

              {:error, error} ->
                throw(
                  {:incompatible,
                   "Component '#{name}' can't drop column '#{column}': #{error.message}"}
                )
            end
          end
      end
    end

    SQL.run!(conn, "UPDATE ecs_components SET columns = ?2 WHERE name = ?1", [
      name,
      Component.to_json(c)
    ])

    if rebuild?, do: rebuild(state, c, fills), else: :ok
  catch
    {:incompatible, reason} -> {:error, Error.new(:incompatible_change, reason)}
  end

  defp fill(conn, table, c, col, where) do
    case Component.default_value(c, col) do
      {:ok, nil} ->
        :ok

      {:ok, value} ->
        SQL.run!(conn, "UPDATE #{table} SET #{SQL.ident(col.name)} = ?1#{where}", [
          stored(col, value)
        ])
    end
  end

  # A table whose foreign keys aren't those its definition asks for, such as
  # one made before References had keys, is rebuilt with them. SQLite can't
  # add a foreign key to an existing table.
  defp ensure_keys(%{conn: conn} = state, c) do
    actual =
      conn
      |> SQL.all!("SELECT \"from\", on_delete FROM pragma_foreign_key_list(?1)", [table(c)])
      |> MapSet.new(fn [from, action] -> {from, action} end)

    if actual == foreign_keys(c), do: :ok, else: rebuild(state, c)
  end

  # Project defaults without writing through the old UNIQUE constraints.
  defp rebuild_source(table, _c, []), do: {SQL.ident(table), []}

  defp rebuild_source(table, c, fills) do
    args =
      for col <- fills do
        {:ok, value} = Component.default_value(c, col)
        stored(col, value)
      end

    fields =
      for col <- c.columns do
        name = SQL.ident(col.name)

        case Enum.find_index(fills, &(&1.name == col.name)) do
          nil -> name
          index -> "COALESCE(#{name}, ?#{index + 1}) AS #{name}"
        end
      end

    {"(SELECT eid, #{Enum.join(fields, ", ")} FROM #{SQL.ident(table)})", args}
  end

  # Replaces nulls in the columns listed in fills with their defaults,
  # then checks uniqueness and References before copying the rows.
  defp rebuild(%{conn: conn}, c, fills \\ []) do
    table = table(c)
    {source, args} = rebuild_source(table, c, fills)
    refs = for %{type: :eid} = col <- c.columns, do: col.name

    dangling =
      for col <- refs,
          [n] =
            SQL.one!(
              conn,
              "SELECT count(*) FROM #{source} WHERE #{SQL.ident(col)} IS NOT NULL " <>
                "AND #{SQL.ident(col)} NOT IN (SELECT eid FROM entities)",
              args
            ),
          n > 0,
          do: "#{n} in '#{col}'"

    duplicated =
      for %{unique: true} = col <- c.columns,
          collate = if(col.case_insensitive, do: " COLLATE NOCASE", else: " COLLATE BINARY"),
          [n] =
            SQL.one!(
              conn,
              "SELECT count(*) FROM (SELECT 1 FROM #{source} " <>
                "WHERE #{SQL.ident(col.name)} IS NOT NULL " <>
                "GROUP BY #{SQL.ident(col.name)}#{collate} HAVING count(*) > 1)",
              args
            ),
          n > 0,
          do: "'#{col.name}' has #{n} value(s) held more than once"

    cond do
      duplicated != [] ->
        {:error,
         Error.new(
           :incompatible_change,
           "Component '#{c.name}' can't be made unique: #{Enum.join(duplicated, ", ")}."
         )}

      dangling != [] ->
        {:error,
         Error.new(
           :dangling_reference,
           "Component '#{c.name}' can't get its Reference keys: " <>
             "#{Enum.join(dangling, ", ")} refer to entities that don't exist."
         )}

      true ->
        new = table <> "__rebuild"
        cols = Enum.map_join(["eid" | Enum.map(c.columns, & &1.name)], ", ", &SQL.ident/1)
        SQL.exec!(conn, create_sql(c, new))

        SQL.run!(
          conn,
          "INSERT INTO #{SQL.ident(new)} (#{cols}) SELECT #{cols} FROM #{source}",
          args
        )

        SQL.exec!(
          conn,
          "DROP TABLE #{SQL.ident(table)}; " <>
            "ALTER TABLE #{SQL.ident(new)} RENAME TO #{SQL.ident(table)}"
        )
    end
  end

  # -- Entities ---------------------------------------------------------------

  @impl true
  def largest_entity_id(%__MODULE__{conn: conn}) do
    [last] = SQL.one!(conn, "SELECT coalesce(max(eid), 0) FROM entities")
    last
  end

  @impl true
  def insert_entity(%__MODULE__{conn: conn}, eid) do
    SQL.run!(conn, "INSERT INTO entities (eid) VALUES (?1)", [eid])
    :ok
  end

  @impl true
  def exists?(%__MODULE__{conn: conn}, eid),
    do: SQL.one!(conn, "SELECT 1 FROM entities WHERE eid = ?1", [eid]) != nil

  # Entity IDs per `IN (…)` statement in `delete/2`
  @delete_batch 500

  @impl true
  def delete(%__MODULE__{conn: conn} = state, eid) do
    ref_defs = read_ref_definitions(conn)

    ref_tables =
      for c <- ref_defs,
          Enum.any?(c.columns, &(&1.type == :eid and &1.on_delete in [:restrict, :cascade])),
          do: SQL.ident(table(c))

    if ref_tables == [] do
      SQL.run!(conn, "DELETE FROM entities WHERE eid = ?1", [eid])
      :ok
    else
      if not exists?(state, eid) do
        :ok
      else
        in_savepoint(state, "odgn_ecs_delete", fn ->
          cascade_cols =
            for c <- ref_defs,
                col <- c.columns,
                col.type == :eid and col.on_delete == :cascade,
                do: {SQL.ident(table(c)), SQL.ident(col.name)}

          doomed =
            cascade_closure(conn, cascade_cols, MapSet.new([eid]), [eid])
            |> MapSet.to_list()
            |> Enum.sort()

          each_eid_chunk(doomed, fn chunk, placeholders ->
            for tbl <- ref_tables do
              SQL.run!(conn, "DELETE FROM #{tbl} WHERE eid IN (#{placeholders})", chunk)
            end
          end)

          each_eid_chunk(doomed, fn chunk, placeholders ->
            SQL.run!(conn, "DELETE FROM entities WHERE eid IN (#{placeholders})", chunk)
          end)

          :ok
        end)
      end
    end
  rescue
    e in Error ->
      if e.message =~ "FOREIGN KEY constraint failed",
        do: {:error, Error.new(:referenced, "Entity #{eid} can't be deleted.")},
        else: reraise(e, __STACKTRACE__)
  end

  defp read_ref_definitions(conn) do
    for [name, json] <-
          SQL.all!(
            conn,
            "SELECT name, columns FROM ecs_components WHERE columns LIKE '%eid%' ORDER BY name"
          ),
        do: read_definition(name, json)
  end

  defp each_eid_chunk(eids, fun) do
    for chunk <- Enum.chunk_every(eids, @delete_batch) do
      fun.(chunk, Enum.map_join(1..length(chunk), ", ", &"?#{&1}"))
    end

    :ok
  end

  defp cascade_closure(_conn, [], acc, _frontier), do: acc
  defp cascade_closure(_conn, _cols, acc, []), do: acc

  defp cascade_closure(conn, cols, acc, frontier) do
    {next_acc, next_frontier} =
      for chunk <- Enum.chunk_every(frontier, @delete_batch),
          placeholders = Enum.map_join(1..length(chunk), ", ", &"?#{&1}"),
          {tbl, col} <- cols,
          [holder] <-
            SQL.all!(conn, "SELECT eid FROM #{tbl} WHERE #{col} IN (#{placeholders})", chunk),
          reduce: {acc, []} do
        {seen, newly} ->
          if MapSet.member?(seen, holder),
            do: {seen, newly},
            else: {MapSet.put(seen, holder), [holder | newly]}
      end

    cascade_closure(conn, cols, next_acc, next_frontier)
  end

  @impl true
  def entities(%__MODULE__{conn: conn}),
    do: for([eid] <- SQL.all!(conn, "SELECT eid FROM entities ORDER BY eid"), do: eid)

  # -- Components -------------------------------------------------------------

  # Rows per statement, before the parameter limit
  @put_batch 256
  # SQLite's limit on a statement's bound parameters
  @max_params 32_766

  @impl true
  def write(_state, _c, []), do: :ok

  def write(state, c, [row]), do: write_rows(state, c, [stored_row(c, row)])

  def write(state, c, rows) do
    # SQLite checks foreign keys at statement end, so a later row for the
    # same entity in one multi-row upsert would overwrite an earlier
    # dangling eid Reference before it is checked.
    has_duplicate_eid? =
      Enum.any?(c.columns, &(&1.type == :eid)) and
        length(Enum.uniq_by(rows, &elem(&1, 0))) < length(rows)

    per_statement =
      if has_duplicate_eid?,
        do: 1,
        else: max(1, min(@put_batch, div(@max_params, length(c.columns) + 1)))

    in_savepoint(state, "ecs_put_many", fn ->
      rows
      |> Enum.map(&stored_row(c, &1))
      |> Enum.chunk_every(per_statement)
      |> Enum.reduce_while(:ok, fn batch, :ok ->
        case write_rows(state, c, batch) do
          :ok -> {:cont, :ok}
          error -> {:halt, error}
        end
      end)
    end)
  end

  defp stored_row(c, {eid, values}),
    do: [eid | Enum.zip_with(c.columns, values, &stored/2)]

  # Upserts `rows` (each `[eid | values]`) in one statement. The write isn't
  # checked first: a component's `eid` references `entities`, so the
  # database refuses one to an entity that doesn't exist. When a statement
  # of several rows fails, which wrote nothing, they are written one by one
  # so the error names the row.
  defp write_rows(state, c, [_, _ | _] = rows) do
    case upsert(state, c, rows) do
      :ok ->
        :ok

      {:error, _} ->
        Enum.reduce_while(rows, :ok, fn row, :ok ->
          case write_rows(state, c, [row]) do
            :ok -> {:cont, :ok}
            error -> {:halt, error}
          end
        end)
    end
  end

  defp write_rows(state, c, [[eid | _]] = rows) do
    case upsert(state, c, rows) do
      :ok ->
        :ok

      {:error, {:sqlite, reason}} ->
        {:error, Error.new(:sqlite, reason)}

      {:error, reason} ->
        # Only a constraint failure is a portable error: a foreign key on a
        # missing entity, or a unique clash. Anything else is SQLite's own.
        cond do
          not (to_string(reason) =~ "constraint failed") ->
            {:error, Error.new(:sqlite, "Component '#{c.name}': #{reason}")}

          exists?(state, eid) ->
            {:error, Error.new(:constraint, "Component '#{c.name}': #{reason}")}

          true ->
            {:error, Error.new(:unknown_entity, "No entity #{eid}.")}
        end
    end
  end

  # An upsert, not INSERT OR REPLACE, which would delete another entity's
  # row to satisfy a unique column
  defp upsert(%{conn: conn}, c, rows) do
    cols = Enum.map(["eid" | Enum.map(c.columns, & &1.name)], &SQL.ident/1)
    row = "(" <> Enum.map_join(cols, ", ", fn _ -> "?" end) <> ")"

    updates =
      case tl(cols) do
        [] -> "NOTHING"
        rest -> "UPDATE SET " <> Enum.map_join(rest, ", ", &"#{&1} = excluded.#{&1}")
      end

    sql =
      "INSERT INTO #{SQL.ident(table(c))} (#{Enum.join(cols, ", ")}) " <>
        "VALUES #{Enum.map_join(rows, ", ", fn _ -> row end)} ON CONFLICT(eid) DO #{updates}"

    case Sqlite3.prepare(conn, sql) do
      {:ok, stmt} ->
        try do
          :ok = Sqlite3.bind(stmt, List.flatten(rows))

          case Sqlite3.step(conn, stmt) do
            :done -> :ok
            {:error, reason} -> {:error, reason}
          end
        after
          Sqlite3.release(conn, stmt)
        end

      {:error, reason} ->
        {:error, {:sqlite, inspect(reason)}}
    end
  end

  @impl true
  def remove(%__MODULE__{conn: conn}, c, eid),
    do: SQL.run!(conn, "DELETE FROM #{SQL.ident(table(c))} WHERE eid = ?1", [eid])

  # -- Queries ----------------------------------------------------------------

  # SQLite joins at most 64 tables in one statement
  @max_joins 60

  @impl true
  def select(%__MODULE__{conn: conn} = state, query, selected)
      when length(selected) > @max_joins do
    # One read transaction, or part of the one that is open, so every
    # statement sees the same rows
    SQL.exec!(conn, "SAVEPOINT odgn_ecs_select")

    parts =
      try do
        selected
        |> Enum.chunk_every(@max_joins)
        |> Enum.map(&select(state, query, &1))
      after
        SQL.exec!(conn, "RELEASE odgn_ecs_select")
      end

    Enum.zip_with(parts, fn parts ->
      {eid, _} = hd(parts)
      {eid, parts |> Enum.map(&elem(&1, 1)) |> Enum.reduce(&Map.merge/2)}
    end)
  end

  def select(%__MODULE__{conn: conn}, query, selected) do
    {decoded, in_sql} = Enum.split_with(query.where, &decoded_condition?(query, &1))
    {sql, args} = plan(%{query | where: in_sql}, decoded, selected)
    rows = SQL.all!(conn, sql, args)

    if decoded == [] do
      Enum.map(rows, &read_row(selected, &1))
    else
      # The page is taken from the rows that meet the decoded conditions
      matching =
        for [eid | values] <- rows,
            {tested, rest} = Enum.split(values, length(decoded)),
            meets_all?(query, decoded, tested),
            do: [eid | rest]

      matching = if query.limit, do: Enum.take(matching, query.limit), else: matching
      Enum.map(matching, &read_row(selected, &1))
    end
  end

  # The SQL for a normalised query and its arguments. Each row has its id, a
  # value for each condition in `decoded`, then the selected components.
  defp plan(query, decoded, selected) do
    required = query.with

    optional =
      (Enum.map(selected, & &1.name) ++ Enum.map(query.order_by, &elem(&1, 0)))
      |> Enum.uniq()
      |> Enum.reject(&(&1 in required))

    names = required ++ optional
    alias_of = names |> Enum.with_index() |> Map.new(fn {n, i} -> {n, "t#{i}"} end)

    # A query with a required component starts from that component's table:
    # its rows exist only for entities that exist, so joining `entities` too
    # would cost a lookup per row and change nothing
    {from, eid, joined} =
      case required do
        [first | _] ->
          a = alias_of[first]
          {"#{SQL.ident(table(first))} #{a}", "#{a}.eid", tl(names)}

        [] ->
          {"entities e", "e.eid", names}
      end

    joins =
      Enum.map_join(joined, "", fn name ->
        kind = if name in required, do: "JOIN", else: "LEFT JOIN"
        a = alias_of[name]
        " #{kind} #{SQL.ident(table(name))} #{a} ON #{a}.eid = #{eid}"
      end)

    {conds, args} =
      query.where
      |> Enum.map(fn {name, prop, op, value} ->
        col = query_column(query, name, prop)
        sql_condition("#{alias_of[name]}.#{SQL.ident(prop)}", op, col, value)
      end)
      |> Enum.unzip()

    {conds, args} =
      case query.eids do
        nil ->
          {conds, args}

        eids ->
          {conds ++ ["#{eid} IN (SELECT value FROM json_each(?))"],
           args ++ [[JSON.encode!(eids)]]}
      end

    args = List.flatten(args)
    where_sql = if conds == [], do: "", else: " WHERE " <> Enum.join(conds, " AND ")

    order_sql =
      query.order_by
      |> Enum.map(fn {name, prop, dir} ->
        "#{alias_of[name]}.#{SQL.ident(prop)} #{if dir == :desc, do: "DESC", else: "ASC"}"
      end)
      |> Kernel.++([eid])
      |> Enum.join(", ")

    {limit_sql, args} =
      case query.limit do
        nil -> {"", args}
        _ when decoded != [] -> {"", args}
        n -> {" LIMIT ?", args ++ [n]}
      end

    cols =
      Enum.flat_map(selected, fn c ->
        a = alias_of[c.name]
        ["#{a}.eid" | Enum.map(c.columns, &"#{a}.#{SQL.ident(&1.name)}")]
      end)

    tested = for {name, prop, _, _} <- decoded, do: "#{alias_of[name]}.#{SQL.ident(prop)}"

    sql =
      "SELECT #{Enum.join([eid | tested ++ cols], ", ")} FROM #{from}#{joins}" <>
        "#{where_sql} ORDER BY #{order_sql}#{limit_sql}"

    {sql, args}
  end

  @int64 -0x8000000000000000..0x7FFFFFFFFFFFFFFF

  # Whether SQL can't evaluate a condition, so its value is read with each row
  # and compared once decoded. JSON is held as text, in which equal values can
  # differ by key order or by how a number is written.
  defp decoded_condition?(query, {name, prop, _op, value}),
    do: query_column(query, name, prop).type in [:json, :array] or beyond_int64?(value)

  defp meets_all?(query, conditions, values) do
    conditions
    |> Enum.zip(values)
    |> Enum.all?(fn {{name, prop, op, target}, stored} ->
      col = query_column(query, name, prop)
      Condition.matches?(col, op, decode_value(name, col, stored), target)
    end)
  end

  defp query_column(query, name, prop),
    do: Enum.find(query.components[name].columns, &(&1.name == prop))

  defp sql_condition(lhs, op, col, value) do
    cond do
      op == :in ->
        values = for v <- value, Condition.column_kind?(col, v), do: query_value(v)
        {"#{lhs} IN (SELECT value FROM json_each(?))", [JSON.encode!(values)]}

      # SQLite would convert or order a value of another kind instead of
      # finding it unequal
      value != nil and not Condition.column_kind?(col, value) ->
        {if(op == :!=, do: "1", else: "0"), []}

      true ->
        {"#{lhs} #{sql_op(op)} ?", [query_value(value)]}
    end
  end

  defp sql_op(:==), do: "IS"
  defp sql_op(:!=), do: "IS NOT"
  defp sql_op(op), do: Atom.to_string(op)

  # SQLite can't bind an integer this large
  defp beyond_int64?(values) when is_list(values), do: Enum.any?(values, &beyond_int64?/1)
  defp beyond_int64?(v), do: is_integer(v) and v not in @int64

  defp read_row(defs, [eid | values]) do
    {data, []} =
      Enum.reduce(defs, {%{}, values}, fn c, {acc, vals} ->
        {[present | row], rest} = Enum.split(vals, length(c.columns) + 1)
        acc = if present == nil, do: acc, else: Map.put(acc, c.name, decode(c, row))
        {acc, rest}
      end)

    {eid, data}
  end

  # -- Change sets ------------------------------------------------------------

  @impl true
  def peek_changes(%__MODULE__{conn: conn}) do
    rows = SQL.all!(conn, "SELECT eid, name, existed FROM temp.ecs_changes ORDER BY eid, name")
    for [eid, name, existed] <- rows, do: {eid, name, existed == 1}
  end

  @impl true
  def take_changes(%__MODULE__{conn: conn} = state) do
    notes = peek_changes(state)
    SQL.exec!(conn, "DELETE FROM temp.ecs_changes")
    notes
  end

  # -- Transactions -----------------------------------------------------------

  @impl true
  def begin(%__MODULE__{conn: conn, flags: flags}) do
    with :ok <- SQL.exec(conn, "BEGIN IMMEDIATE") do
      if flags, do: :atomics.add(flags, 4, 1)
      :ok
    end
  end

  @impl true
  def commit(%__MODULE__{conn: conn, flags: flags}) do
    with :ok <- SQL.exec(conn, "COMMIT") do
      if flags, do: :atomics.put(flags, 4, 0)
      :ok
    end
  end

  @impl true
  def rollback(%__MODULE__{conn: conn, flags: flags}) do
    with :ok <- SQL.exec(conn, "ROLLBACK") do
      if flags, do: :atomics.put(flags, 4, 0)
      reset_ready(flags)
      :ok
    end
  end

  @impl true
  def savepoint(%__MODULE__{conn: conn, flags: flags}, name) do
    with :ok <- SQL.exec(conn, "SAVEPOINT #{savepoint_name(name)}") do
      if flags, do: :atomics.add(flags, 4, 1)
      :ok
    end
  end

  @impl true
  def release(%__MODULE__{conn: conn, flags: flags}, name) do
    with :ok <- SQL.exec(conn, "RELEASE #{savepoint_name(name)}") do
      if flags, do: dec_tx(conn, flags)
      :ok
    end
  end

  @impl true
  def rollback_to(%__MODULE__{conn: conn, flags: flags}, name) do
    with :ok <- SQL.exec(conn, "ROLLBACK TO #{savepoint_name(name)}"),
         :ok <- SQL.exec(conn, "RELEASE #{savepoint_name(name)}") do
      if flags, do: dec_tx(conn, flags)
      reset_ready(flags)
      :ok
    end
  end

  # SQLite ignores ASCII case in savepoint names, and the Store doesn't. Hex
  # keeps every name distinct.
  defp savepoint_name(name), do: "sp_" <> Base.encode16(to_string(name))

  # Ending a savepoint also ends those opened inside it, so the count can run
  # high. SQLite knows when the whole transaction has ended.
  defp dec_tx(conn, flags) do
    case Exqlite.Sqlite3.transaction_status(conn) do
      {:ok, :idle} -> :atomics.put(flags, 4, 0)
      _ -> :atomics.put(flags, 4, max(:atomics.get(flags, 4) - 1, 0))
    end
  end

  defp reset_ready(nil), do: :ok

  defp reset_ready(flags) do
    :atomics.put(flags, 1, 0)
    :atomics.put(flags, 2, 0)
    :ok
  end

  # Runs `fun` in a savepoint: released on `:ok`, rolled back otherwise
  defp in_savepoint(state, name, fun) do
    :ok = savepoint(state, name)

    result =
      try do
        fun.()
      rescue
        e ->
          rollback_to(state, name)
          reraise e, __STACKTRACE__
      end

    case result do
      :ok ->
        :ok = release(state, name)
        :ok

      other ->
        :ok = rollback_to(state, name)
        other
    end
  end

  # -- Systems ----------------------------------------------------------------

  @impl true
  def system_runs(%__MODULE__{conn: conn}) do
    if table_exists?(conn, "ecs_systems") do
      conn
      |> SQL.all!("SELECT name, last_run FROM ecs_systems")
      |> Map.new(fn [name, at] -> {name, at} end)
    else
      %{}
    end
  end

  @impl true
  def record_system_run(%__MODULE__{conn: conn}, name, at) do
    SQL.exec!(conn, @systems)

    SQL.run!(
      conn,
      "INSERT INTO ecs_systems (name, last_run) VALUES (?1, ?2) " <>
        "ON CONFLICT(name) DO UPDATE SET last_run = excluded.last_run",
      [name, at]
    )
  end

  # -- EDL history ------------------------------------------------------------

  defp table_exists?(conn, name) do
    SQL.one!(conn, "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?1", [name]) !=
      nil
  end

  defp has_edl_table?(%__MODULE__{conn: conn, flags: flags}, name) do
    (flags != nil and :atomics.get(flags, 1) == 1) or table_exists?(conn, name)
  end

  @impl true
  def edl_ensure(%__MODULE__{conn: conn, flags: flags}) do
    if flags == nil or :atomics.get(flags, 1) == 0 or not table_exists?(conn, "edl_lineage") do
      SQL.exec!(conn, @edl_schema)
      SQL.exec!(conn, @edl_reuse_trigger)
      if flags, do: :atomics.put(flags, 1, 1)
    end

    migrate_legacy_definition_names(conn)
    :ok
  end

  defp migrate_legacy_definition_names(conn) do
    if table_exists?(conn, "edl_definition_name") do
      table = SQL.ident(table("edl_definition"))

      SQL.exec!(
        conn,
        "INSERT INTO #{table} (eid, name) " <>
          "SELECT eid, name FROM edl_definition_name WHERE eid IN (SELECT eid FROM entities) " <>
          "ON CONFLICT DO NOTHING; " <>
          "INSERT OR IGNORE INTO edl_deleted_name (name, eid) " <>
          "SELECT name, eid FROM edl_definition_name WHERE eid NOT IN (SELECT eid FROM entities); " <>
          "DROP TABLE edl_definition_name"
      )
    end
  end

  @impl true
  def edl_hash(%__MODULE__{conn: conn} = state) do
    if has_edl_table?(state, "edl_meta") do
      case SQL.one!(conn, "SELECT value FROM edl_meta WHERE key = 'hash'") do
        [hash] -> hash
        nil -> nil
      end
    end
  end

  @impl true
  def edl_put_hash(%__MODULE__{conn: conn} = state, hash) do
    edl_ensure(state)
    SQL.run!(conn, "INSERT OR REPLACE INTO edl_meta (key, value) VALUES ('hash', ?1)", [hash])
  end

  @impl true
  def edl_atom_names(%__MODULE__{conn: conn} = state) do
    if has_edl_table?(state, "edl_lineage") do
      for [name] <-
            SQL.all!(conn, "SELECT name FROM edl_lineage WHERE kind = 'atom' ORDER BY rowid"),
          do: name
    else
      []
    end
  end

  @impl true
  def edl_atom_lineage(%__MODULE__{conn: conn} = state, name) do
    if has_edl_table?(state, "edl_lineage") do
      case SQL.one!(conn, "SELECT bases FROM edl_lineage WHERE kind = 'atom' AND name = ?1", [
             name
           ]) do
        [bases] -> JSON.decode!(bases)
        nil -> nil
      end
    end
  end

  @impl true
  def edl_replace_atoms(%__MODULE__{conn: conn} = state, atoms) do
    edl_ensure(state)

    SQL.exec!(
      conn,
      "DELETE FROM edl_lineage WHERE kind = 'atom'; DELETE FROM edl_script_owner WHERE kind = 'atom'"
    )

    for %{name: name, bases: bases, src: src} <- atoms do
      SQL.run!(
        conn,
        "INSERT OR REPLACE INTO edl_lineage (kind, name, bases) VALUES ('atom', ?1, ?2)",
        [name, JSON.encode!(bases)]
      )

      if src do
        SQL.run!(
          conn,
          "INSERT OR REPLACE INTO edl_script_owner (kind, name, src) VALUES ('atom', ?1, ?2)",
          [name, src]
        )
      end
    end

    :ok
  end

  @impl true
  def edl_entity_lineage(%__MODULE__{conn: conn} = state, eid) do
    if has_edl_table?(state, "edl_lineage") do
      case SQL.one!(
             conn,
             "SELECT bases FROM edl_lineage WHERE kind = 'entity' AND name = ?1 " <>
               "AND EXISTS (SELECT 1 FROM entities WHERE eid = ?2)",
             [Integer.to_string(eid), eid]
           ) do
        [bases] -> JSON.decode!(bases)
        nil -> []
      end
    else
      []
    end
  end

  @impl true
  def edl_put_entity_lineage(%__MODULE__{conn: conn} = state, eid, bases) do
    edl_ensure(state)

    SQL.run!(
      conn,
      "INSERT OR REPLACE INTO edl_lineage (kind, name, bases) VALUES ('entity', ?1, ?2)",
      [Integer.to_string(eid), JSON.encode!(bases)]
    )
  end

  @impl true
  def edl_script_owners(%__MODULE__{conn: conn} = state) do
    if has_edl_table?(state, "edl_script_owner") do
      conn
      |> SQL.all!(
        "SELECT kind, name, src FROM edl_script_owner " <>
          "WHERE kind = 'atom' OR CAST(name AS INTEGER) IN (SELECT eid FROM entities) " <>
          "ORDER BY kind = 'entity', rowid"
      )
      |> Enum.map(fn
        ["atom", name, src] -> %{kind: :atom, name: name, src: src}
        ["entity", eid, src] -> %{kind: :entity, eid: String.to_integer(eid), src: src}
      end)
    else
      []
    end
  end

  @impl true
  def edl_sync_entity_scripts(%__MODULE__{conn: conn} = state, entries) do
    edl_ensure(state)

    existing =
      for [eid, src] <-
            SQL.all!(
              conn,
              "SELECT CAST(name AS INTEGER), src FROM edl_script_owner " <>
                "WHERE kind = 'entity' AND CAST(name AS INTEGER) IN (SELECT eid FROM entities) " <>
                "ORDER BY rowid"
            ),
          do: {eid, src}

    mentioned = MapSet.new(entries, &elem(&1, 0))

    ordered =
      for({eid, src} <- entries, src != nil, do: {eid, src}) ++
        for({eid, src} <- existing, not MapSet.member?(mentioned, eid), do: {eid, src})

    SQL.exec!(conn, "DELETE FROM edl_script_owner WHERE kind = 'entity'")

    for {eid, src} <- ordered do
      SQL.run!(
        conn,
        "INSERT OR REPLACE INTO edl_script_owner (kind, name, src) VALUES ('entity', ?1, ?2)",
        [Integer.to_string(eid), src]
      )
    end

    :ok
  end

  @impl true
  def edl_deleted_names(%__MODULE__{conn: conn} = state) do
    if has_edl_table?(state, "edl_deleted_name") do
      for [name, eid] <- SQL.all!(conn, "SELECT name, eid FROM edl_deleted_name"),
          into: %{},
          do: {name, eid}
    else
      %{}
    end
  end

  @impl true
  def edl_put_deleted_name(%__MODULE__{conn: conn} = state, name, eid) do
    edl_ensure(state)

    SQL.run!(
      conn,
      "INSERT OR REPLACE INTO edl_deleted_name (name, eid) VALUES (?1, ?2)",
      [name, eid]
    )
  end

  @impl true
  def edl_delete_deleted_name(%__MODULE__{conn: conn} = state, name) do
    if has_edl_table?(state, "edl_deleted_name") do
      SQL.run!(conn, "DELETE FROM edl_deleted_name WHERE name = ?1", [name])
    else
      :ok
    end
  end

  @impl true
  def edl_values(%__MODULE__{conn: conn} = state, eid) do
    if has_edl_table?(state, "edl_value") do
      conn
      |> SQL.all!(
        "SELECT component, value FROM edl_value WHERE eid = ?1 " <>
          "AND EXISTS (SELECT 1 FROM entities WHERE eid = ?1)",
        [eid]
      )
      |> Map.new(fn [c, v] -> {c, JSON.decode!(v)} end)
    else
      %{}
    end
  end

  @impl true
  def edl_replace_values(%__MODULE__{conn: conn} = state, eid, values) do
    edl_ensure(state)
    SQL.run!(conn, "DELETE FROM edl_value WHERE eid = ?1", [eid])

    for {component, data} <- values do
      SQL.run!(
        conn,
        "INSERT OR REPLACE INTO edl_value (eid, component, value) VALUES (?1, ?2, ?3)",
        [eid, component, Component.stable_json(data)]
      )
    end

    :ok
  end

  # -- Engine state -----------------------------------------------------------

  @impl true
  def engine_ensure(%__MODULE__{conn: conn, flags: flags}) do
    if flags == nil or :atomics.get(flags, 2) == 0 or not table_exists?(conn, "ecs_engine_timers") do
      SQL.exec!(conn, @engine_schema)

      if table_exists?(conn, "c_talk_timer") do
        SQL.exec!(conn, """
        INSERT OR IGNORE INTO ecs_engine_timers (owner, script, name, at, message, args)
          SELECT owner, script, name, at, message, args FROM c_talk_timer ORDER BY at, eid;
        DELETE FROM entities WHERE eid IN (SELECT eid FROM c_talk_timer);
        """)
      end

      if flags, do: :atomics.put(flags, 2, 1)
    end

    :ok
  end

  @impl true
  def engine_world_time(%__MODULE__{conn: conn}) do
    if table_exists?(conn, "ecs_engine_meta") do
      case SQL.one!(conn, "SELECT value FROM ecs_engine_meta WHERE key = 'world_time'") do
        [value] -> OdgnEcsEngine.Tables.parse_stored_world_time!(value)
        nil -> 0
      end
    else
      0
    end
  end

  @impl true
  def engine_put_world_time(%__MODULE__{conn: conn} = state, ms) do
    engine_ensure(state)

    SQL.run!(
      conn,
      "INSERT INTO ecs_engine_meta (key, value) VALUES ('world_time', ?1) " <>
        "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      [Integer.to_string(ms)]
    )
  end

  @impl true
  def engine_schedule_timer(%__MODULE__{conn: conn, flags: flags} = state, t) do
    engine_ensure(state)

    in_savepoint_value(state, "ecs_schedule_timer", fn ->
      current_max =
        case SQL.one!(conn, "SELECT max(id) FROM ecs_engine_timers") do
          [n] when is_integer(n) -> n
          _ -> 0
        end

      floor = if flags, do: :atomics.get(flags, 3), else: 0
      id = max(current_max, floor) + 1
      if flags, do: :atomics.put(flags, 3, id)

      SQL.run!(
        conn,
        "DELETE FROM ecs_engine_timers WHERE owner = ?1 AND script = ?2 AND name = ?3",
        [t.owner, t.script, t.name]
      )

      SQL.run!(
        conn,
        "INSERT INTO ecs_engine_timers (id, owner, script, name, at, message, args) " <>
          "VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
        [id, t.owner, t.script, t.name, t.at, t.message, t.args]
      )

      {:ok, id}
    end)
  end

  @impl true
  def engine_restore_timer(%__MODULE__{conn: conn, flags: flags} = state, t) do
    engine_ensure(state)

    in_savepoint_value(state, "ecs_restore_timer", fn ->
      id = t["id"]

      SQL.run!(
        conn,
        "DELETE FROM ecs_engine_timers WHERE id = ?1 OR (owner = ?2 AND script = ?3 AND name = ?4)",
        [id, t["owner"], t["script"], t["name"]]
      )

      SQL.run!(
        conn,
        "INSERT INTO ecs_engine_timers (id, owner, script, name, at, message, args) " <>
          "VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
        [id, t["owner"], t["script"], t["name"], t["at"], t["message"], t["args"]]
      )

      if flags do
        floor = :atomics.get(flags, 3)
        if id > floor, do: :atomics.put(flags, 3, id)
      end

      :ok
    end)
  end

  defp in_savepoint_value(state, name, fun) do
    :ok = savepoint(state, name)

    try do
      result = fun.()
      :ok = release(state, name)
      result
    rescue
      e ->
        rollback_to(state, name)
        reraise e, __STACKTRACE__
    end
  end

  @impl true
  def engine_cancel_timer(%__MODULE__{conn: conn}, owner, script, name) do
    if table_exists?(conn, "ecs_engine_timers") do
      SQL.run!(
        conn,
        "DELETE FROM ecs_engine_timers WHERE owner = ?1 AND script = ?2 AND name = ?3",
        [owner, script, name]
      )
    else
      :ok
    end
  end

  @impl true
  def engine_remove_timer(%__MODULE__{conn: conn}, id) do
    if table_exists?(conn, "ecs_engine_timers") do
      SQL.run!(conn, "DELETE FROM ecs_engine_timers WHERE id = ?1", [id])
    else
      :ok
    end
  end

  @impl true
  def engine_list_timers(%__MODULE__{conn: conn}, filter) do
    if table_exists?(conn, "ecs_engine_timers") do
      {conds, params} =
        Enum.reduce(filter, {[], []}, fn
          {:due_at, at}, {c, p} -> {c ++ ["at <= ?#{length(p) + 1}"], p ++ [at]}
          {:id, id}, {c, p} -> {c ++ ["id = ?#{length(p) + 1}"], p ++ [id]}
          {:owner, owner}, {c, p} -> {c ++ ["owner = ?#{length(p) + 1}"], p ++ [owner]}
          {:script, script}, {c, p} -> {c ++ ["script = ?#{length(p) + 1}"], p ++ [script]}
        end)

      where = if conds == [], do: "", else: "WHERE " <> Enum.join(conds, " AND ") <> " "
      order = if Keyword.has_key?(filter, :due_at), do: "ORDER BY at, id", else: "ORDER BY id"

      for [id, owner, script, name, at, message, args] <-
            SQL.all!(
              conn,
              "SELECT #{@timer_columns} FROM ecs_engine_timers #{where}#{order}",
              params
            ) do
        %{
          "id" => id,
          "owner" => owner,
          "script" => script,
          "name" => name,
          "at" => at,
          "message" => message,
          "args" => args
        }
      end
    else
      []
    end
  end

  @impl true
  def engine_next_timer_at(%__MODULE__{conn: conn}) do
    if table_exists?(conn, "ecs_engine_timers") do
      case SQL.one!(conn, "SELECT min(at) FROM ecs_engine_timers") do
        [at] -> at
        nil -> nil
      end
    end
  end

  @impl true
  def engine_insert_waiting(%__MODULE__{conn: conn} = state, actor, input) do
    engine_ensure(state)

    SQL.run!(conn, "INSERT INTO ecs_engine_waiting (actor, input) VALUES (?1, ?2)", [actor, input])

    [id] = SQL.one!(conn, "SELECT last_insert_rowid()")
    {:ok, id}
  end

  @impl true
  def engine_delete_waiting(%__MODULE__{conn: conn}, id) do
    if table_exists?(conn, "ecs_engine_waiting") do
      SQL.run!(conn, "DELETE FROM ecs_engine_waiting WHERE id = ?1", [id])
    else
      :ok
    end
  end

  @impl true
  def engine_list_waiting(%__MODULE__{conn: conn}) do
    if table_exists?(conn, "ecs_engine_waiting") do
      SQL.all!(conn, "SELECT actor, input FROM ecs_engine_waiting ORDER BY id")
      |> Enum.map(fn [actor, input] -> %{actor: actor, input: input} end)
    else
      []
    end
  end

  @impl true
  def engine_take_waiting(%__MODULE__{conn: conn}) do
    if table_exists?(conn, "ecs_engine_waiting") do
      waiting =
        for [actor, input] <-
              SQL.all!(conn, "SELECT actor, input FROM ecs_engine_waiting ORDER BY id"),
            do: %{actor: actor, input: input}

      SQL.run!(conn, "DELETE FROM ecs_engine_waiting")
      waiting
    else
      []
    end
  end

  @impl true
  def engine_get_receipt(%__MODULE__{conn: conn}, key) do
    if table_exists?(conn, "ecs_engine_receipts") do
      case SQL.one!(
             conn,
             "SELECT key, world_time, result FROM ecs_engine_receipts WHERE key = ?1",
             [key]
           ) do
        [k, wt, raw] -> {:ok, decode_receipt(k, wt, raw)}
        nil -> :not_found
      end
    else
      :not_found
    end
  end

  @impl true
  def engine_put_receipt(%__MODULE__{conn: conn} = state, receipt) do
    engine_ensure(state)
    encoded = if receipt.has_result, do: Component.stable_json(receipt.result), else: nil

    SQL.run!(
      conn,
      "INSERT INTO ecs_engine_receipts (key, world_time, result) VALUES (?1, ?2, ?3)",
      [receipt.key, receipt.world_time, encoded]
    )
  end

  @impl true
  def engine_list_receipts(%__MODULE__{conn: conn}) do
    if table_exists?(conn, "ecs_engine_receipts") do
      for [k, wt, raw] <-
            SQL.all!(
              conn,
              "SELECT key, world_time, result FROM ecs_engine_receipts ORDER BY key ASC"
            ) do
        decode_receipt(k, wt, raw)
      end
    else
      []
    end
  end

  @impl true
  def engine_prune_receipts(%__MODULE__{conn: conn}, opts) do
    if not table_exists?(conn, "ecs_engine_receipts") or Keyword.get(opts, :keys) == [] do
      {:ok, 0}
    else
      {conds, params} = {[], []}

      {conds, params} =
        case Keyword.fetch(opts, :keys) do
          {:ok, keys} ->
            {conds ++ ["key IN (SELECT value FROM json_each(?#{length(params) + 1}))"],
             params ++ [JSON.encode!(keys)]}

          :error ->
            {conds, params}
        end

      {conds, params} =
        case Keyword.fetch(opts, :before_world_time) do
          {:ok, before} ->
            {conds ++ ["world_time < ?#{length(params) + 1}"], params ++ [before]}

          :error ->
            {conds, params}
        end

      where = if conds == [], do: "", else: " WHERE " <> Enum.join(conds, " AND ")
      SQL.run!(conn, "DELETE FROM ecs_engine_receipts#{where}", params)
      [deleted] = SQL.one!(conn, "SELECT changes()")
      {:ok, deleted}
    end
  end

  defp decode_receipt(key, world_time, nil),
    do: %{key: key, world_time: world_time, has_result: false}

  defp decode_receipt(key, world_time, raw),
    do: %{key: key, world_time: world_time, has_result: true, result: JSON.decode!(raw)}

  # -- Host collections -------------------------------------------------------

  defp host_table(:string), do: "ecs_host_items_string"
  defp host_table(:int), do: "ecs_host_items_int"

  @impl true
  def host_collections(%__MODULE__{conn: conn}) do
    for [name, key_type] <-
          SQL.all!(conn, "SELECT name, key_type FROM ecs_host_collections ORDER BY name"),
        into: %{} do
      {name, if(key_type == "int", do: :int, else: :string)}
    end
  end

  @impl true
  def host_define_collection(%__MODULE__{conn: conn}, name, key_type) do
    SQL.run!(
      conn,
      "INSERT OR IGNORE INTO ecs_host_collections (name, key_type) VALUES (?1, ?2)",
      [name, Atom.to_string(key_type)]
    )
  end

  @impl true
  def host_get(%__MODULE__{conn: conn}, collection, key_type, key) do
    case SQL.one!(
           conn,
           "SELECT value FROM #{host_table(key_type)} WHERE collection = ?1 AND key = ?2",
           [collection, key]
         ) do
      [raw] -> {:ok, JSON.decode!(raw)}
      nil -> :not_found
    end
  end

  @impl true
  def host_put(%__MODULE__{conn: conn}, collection, key_type, key, value) do
    SQL.run!(
      conn,
      "INSERT INTO #{host_table(key_type)} (collection, key, value) VALUES (?1, ?2, ?3) " <>
        "ON CONFLICT(collection, key) DO UPDATE SET value = excluded.value",
      [collection, key, Component.stable_json(value)]
    )
  end

  @impl true
  def host_delete(%__MODULE__{conn: conn}, collection, key_type, key) do
    SQL.run!(
      conn,
      "DELETE FROM #{host_table(key_type)} WHERE collection = ?1 AND key = ?2",
      [collection, key]
    )
  end

  @impl true
  def host_scan(%__MODULE__{conn: conn}, collection, key_type, opts) do
    {conds, params} = {["collection = ?1"], [collection]}

    {conds, params} =
      case Keyword.fetch(opts, :from) do
        {:ok, from} -> {conds ++ ["key >= ?#{length(params) + 1}"], params ++ [from]}
        :error -> {conds, params}
      end

    {conds, params} =
      case Keyword.fetch(opts, :to) do
        {:ok, to} -> {conds ++ ["key <= ?#{length(params) + 1}"], params ++ [to]}
        :error -> {conds, params}
      end

    {limit_sql, params} =
      case Keyword.fetch(opts, :limit) do
        {:ok, limit} -> {" LIMIT ?#{length(params) + 1}", params ++ [limit]}
        :error -> {"", params}
      end

    order = if Keyword.get(opts, :order) == :desc, do: "DESC", else: "ASC"
    where = Enum.join(conds, " AND ")

    sql =
      "SELECT key, value FROM #{host_table(key_type)} WHERE #{where} ORDER BY key #{order}#{limit_sql}"

    for [key, raw] <- SQL.all!(conn, sql, params), do: {key, JSON.decode!(raw)}
  end

  @impl true
  def host_count(%__MODULE__{conn: conn}, collection, key_type) do
    [count] =
      SQL.one!(
        conn,
        "SELECT COUNT(*) FROM #{host_table(key_type)} WHERE collection = ?1",
        [collection]
      )

    count
  end

  # -- Values -----------------------------------------------------------------

  # A value as SQLite stores it
  defp stored(_col, nil), do: nil
  defp stored(%Column{type: :boolean}, v), do: if(v, do: 1, else: 0)
  defp stored(%Column{type: t}, v) when t in [:json, :array], do: JSON.encode!(v)
  defp stored(_col, v), do: v

  # One value of a column's kind, as it is compared in a query
  defp query_value(v) when is_boolean(v), do: if(v, do: 1, else: 0)
  defp query_value(v), do: v

  defp decode(%Component{name: name, columns: columns}, values) do
    columns
    |> Enum.zip(values)
    |> Map.new(fn {col, v} -> {col.name, decode_value(name, col, v)} end)
  end

  defp decode_value(_name, _col, nil), do: nil
  defp decode_value(_name, %Column{type: :boolean}, v), do: v == 1
  defp decode_value(_name, %Column{type: :float}, v), do: v / 1
  defp decode_value(_name, %Column{type: t}, v) when t in [:json, :array], do: JSON.decode!(v)

  defp decode_value(name, %Column{type: t} = col, v) when t in [:int, :eid] do
    if is_integer(v) do
      v
    else
      raise Error.new(
              :invalid_value,
              "Component '#{name}' '#{col.name}' holds non-integer value #{inspect(v)}."
            )
    end
  end

  defp decode_value(_name, _col, v), do: v

  # -- SQL --------------------------------------------------------------------

  defp create_sql(%Component{} = c, table \\ nil) do
    cols =
      Enum.map(c.columns, fn col ->
        sql_column(col) <> if(col.unique, do: " UNIQUE", else: "") <> references(col)
      end)

    "CREATE TABLE #{SQL.ident(table || table(c))} (" <>
      Enum.join(
        ["eid INTEGER PRIMARY KEY REFERENCES entities(eid) ON DELETE CASCADE" | cols],
        ", "
      ) <>
      ")"
  end

  defp references(%Column{type: :eid, on_delete: on_delete}),
    do: " REFERENCES entities(eid) ON DELETE #{sql_action(on_delete)}"

  defp references(_col), do: ""

  # Store `delete/2` removes cascaded holders itself and raw SQL deletes use
  # the cascade trigger, so the key itself only needs to stay out of the way
  defp sql_action(:restrict), do: "RESTRICT"
  defp sql_action(:nullify), do: "SET NULL"
  defp sql_action(:cascade), do: "CASCADE"

  # The foreign keys the table should have, as `{column, action}` pairs in
  # the form `PRAGMA foreign_key_list` gives them
  defp foreign_keys(%Component{columns: columns}) do
    keys = for %Column{type: :eid} = col <- columns, do: {col.name, sql_action(col.on_delete)}
    MapSet.new([{"eid", "CASCADE"} | keys])
  end

  defp cascade_trigger(table, col_name), do: SQL.ident("t_#{table}_#{col_name}")

  # Triggers that delete an entity holding a `:cascade` Reference to one
  # being deleted, and drop those of any other column in `c`, so it can run
  # on every definition. Store `delete/2` removes cascaded holders itself;
  # the trigger stays for raw SQL deletes. Columns removed by a redefinition
  # are no longer in `c`, so `drop_cascade_sql/1` drops `previous`'s cascade
  # triggers first.
  defp cascade_sql(%Component{} = c) do
    table = table(c)

    Enum.map_join(c.columns, " ", fn col ->
      trigger = cascade_trigger(table, col.name)

      if col.type == :eid and col.on_delete == :cascade do
        "CREATE TRIGGER IF NOT EXISTS #{trigger} BEFORE DELETE ON entities BEGIN " <>
          "DELETE FROM entities WHERE eid IN " <>
          "(SELECT eid FROM #{SQL.ident(table)} WHERE #{SQL.ident(col.name)} = OLD.eid); END;"
      else
        "DROP TRIGGER IF EXISTS #{trigger};"
      end
    end)
  end

  # Drops every `:cascade` trigger belonging to `c` before a redefinition
  # alters or rebuilds its table, including columns the new definition drops.
  defp drop_cascade_sql(%Component{} = c) do
    table = table(c)

    c.columns
    |> Enum.filter(&(&1.type == :eid and &1.on_delete == :cascade))
    |> Enum.map_join(" ", fn col ->
      "DROP TRIGGER IF EXISTS #{cascade_trigger(table, col.name)};"
    end)
  end

  # Temporary triggers, on this connection only, that note in
  # `temp.ecs_changes` each entity whose component is added, changed or
  # removed, and whether it had the component before (see
  # `take_changes/1`). Nothing is written to the World file.
  defp change_sql(%Component{} = c) do
    table = SQL.ident(table(c))
    name = "'" <> String.replace(c.name, "'", "''") <> "'"
    trigger = &SQL.ident("ecs_changes_#{table(c)}_#{&1}")
    # The check for an entity already noted is the trigger's WHEN, not a WHERE
    # in its body: a trigger whose WHEN fails costs far less than one whose
    # body runs and inserts nothing, and most writes are to an entity already
    # noted. Not INSERT OR IGNORE: an outer statement's conflict policy
    # overrides it.
    fresh = &"NOT EXISTS (SELECT 1 FROM ecs_changes WHERE name = #{name} AND eid = #{&1})"

    note =
      &"BEGIN INSERT INTO ecs_changes (name, eid, existed) VALUES (#{name}, #{&1}, #{&2}); END;"

    differs =
      Enum.map_join(c.columns, " OR ", fn col ->
        col = SQL.ident(col.name)
        "OLD.#{col} IS NOT NEW.#{col}"
      end)

    "CREATE TEMP TRIGGER IF NOT EXISTS #{trigger.("i")} AFTER INSERT ON main.#{table} " <>
      "WHEN #{fresh.("NEW.eid")} #{note.("NEW.eid", 0)} " <>
      "CREATE TEMP TRIGGER IF NOT EXISTS #{trigger.("d")} AFTER DELETE ON main.#{table} " <>
      "WHEN #{fresh.("OLD.eid")} #{note.("OLD.eid", 1)}" <>
      if(differs == "",
        do: "",
        else:
          " CREATE TEMP TRIGGER IF NOT EXISTS #{trigger.("u")} AFTER UPDATE ON main.#{table} " <>
            "WHEN (#{differs}) AND #{fresh.("OLD.eid")} #{note.("OLD.eid", 1)}"
      )
  end

  # Drops the triggers of `change_sql/1`, so the table can change
  defp drop_change_sql(%Component{} = c) do
    Enum.map_join(~w(i u d), " ", fn op ->
      "DROP TRIGGER IF EXISTS temp.#{SQL.ident("ecs_changes_#{table(c)}_#{op}")};"
    end)
  end

  # Gives each indexed column an index, and drops the index of any other, so
  # that it can run on every definition, changed or not
  defp index_sql(%Component{} = c) do
    table = table(c)

    Enum.map_join(c.columns, " ", fn col ->
      index = SQL.ident("i_#{table}_#{col.name}")

      if indexed?(col),
        do:
          "CREATE INDEX IF NOT EXISTS #{index} ON #{SQL.ident(table)} (#{SQL.ident(col.name)});",
        else: "DROP INDEX IF EXISTS #{index};"
    end)
  end

  defp indexed?(%Column{unique: true}), do: false
  defp indexed?(%Column{type: :eid}), do: true
  defp indexed?(%Column{index: index}), do: index == true

  defp sql_column(%Column{} = col),
    do:
      SQL.ident(col.name) <>
        " " <> sql_type(col.type) <> if(col.case_insensitive, do: " COLLATE NOCASE", else: "")

  defp sql_type(t) when t in [:int, :eid, :boolean], do: "INTEGER"
  defp sql_type(:float), do: "REAL"
  defp sql_type(_), do: "TEXT"
end
