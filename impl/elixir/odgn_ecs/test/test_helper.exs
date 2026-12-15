defmodule OdgnEcs.Corpus do
  @moduledoc false
  # The shared cases in corpus/ (corpus/README.md). A missing or empty suite,
  # or a file without cases, fails compilation rather than testing nothing.

  @dir Path.expand("../../../../corpus", __DIR__)

  @doc "The suite's files as `{path, \"suite/file.json\", spec}`."
  def suite!(name) do
    files = Path.wildcard(Path.join([@dir, name, "*.json"]))
    if files == [], do: raise("corpus/#{name} has no cases")

    for file <- files do
      spec = file |> File.read!() |> JSON.decode!()
      label = "#{name}/#{Path.basename(file)}"

      if not is_list(spec["cases"]) or spec["cases"] == [],
        do: raise("corpus/#{label} has no cases")

      {file, label, spec}
    end
  end
end

defmodule OdgnEcs.PortableBackend do
  @moduledoc false
  # Wraps `OdgnEcs.SQLite` behind only the portable `OdgnEcs.Store` contract,
  # so any accidental `OdgnEcs.SQLite.conn!/1` call raises `ArgumentError`.
  @behaviour OdgnEcs.Store

  alias OdgnEcs.SQLite

  @impl true
  def open(target, opts) do
    with {:ok, state} <- SQLite.open(target, opts), do: {:ok, %{sqlite: state}}
  end

  @impl true
  def close(%{sqlite: s}), do: SQLite.close(s)
  @impl true
  def definitions(%{sqlite: s}), do: SQLite.definitions(s)
  @impl true
  def definition(%{sqlite: s}, name), do: SQLite.definition(s, name)
  @impl true
  def define(%{sqlite: s}, prev, next, changes), do: SQLite.define(s, prev, next, changes)
  @impl true
  def create(%{sqlite: s}), do: SQLite.create(s)
  @impl true
  def exists?(%{sqlite: s}, eid), do: SQLite.exists?(s, eid)
  @impl true
  def delete(%{sqlite: s}, eid), do: SQLite.delete(s, eid)
  @impl true
  def entities(%{sqlite: s}), do: SQLite.entities(s)
  @impl true
  def write(%{sqlite: s}, c, rows), do: SQLite.write(s, c, rows)
  @impl true
  def remove(%{sqlite: s}, c, eid), do: SQLite.remove(s, c, eid)
  @impl true
  def select(%{sqlite: s}, query, selected), do: SQLite.select(s, query, selected)
  @impl true
  def take_changes(%{sqlite: s}), do: SQLite.take_changes(s)
  @impl true
  def begin(%{sqlite: s}), do: SQLite.begin(s)
  @impl true
  def commit(%{sqlite: s}), do: SQLite.commit(s)
  @impl true
  def rollback(%{sqlite: s}), do: SQLite.rollback(s)
  @impl true
  def savepoint(%{sqlite: s}, name), do: SQLite.savepoint(s, name)
  @impl true
  def release(%{sqlite: s}, name), do: SQLite.release(s, name)
  @impl true
  def rollback_to(%{sqlite: s}, name), do: SQLite.rollback_to(s, name)
  @impl true
  def system_runs(%{sqlite: s}), do: SQLite.system_runs(s)
  @impl true
  def record_system_run(%{sqlite: s}, name, at), do: SQLite.record_system_run(s, name, at)
  @impl true
  def edl_ensure(%{sqlite: s}), do: SQLite.edl_ensure(s)
  @impl true
  def edl_hash(%{sqlite: s}), do: SQLite.edl_hash(s)
  @impl true
  def edl_put_hash(%{sqlite: s}, hash), do: SQLite.edl_put_hash(s, hash)
  @impl true
  def edl_atom_names(%{sqlite: s}), do: SQLite.edl_atom_names(s)
  @impl true
  def edl_atom_lineage(%{sqlite: s}, name), do: SQLite.edl_atom_lineage(s, name)
  @impl true
  def edl_replace_atoms(%{sqlite: s}, atoms), do: SQLite.edl_replace_atoms(s, atoms)
  @impl true
  def edl_entity_lineage(%{sqlite: s}, eid), do: SQLite.edl_entity_lineage(s, eid)
  @impl true
  def edl_put_entity_lineage(%{sqlite: s}, eid, bases),
    do: SQLite.edl_put_entity_lineage(s, eid, bases)

  @impl true
  def edl_script_owners(%{sqlite: s}), do: SQLite.edl_script_owners(s)
  @impl true
  def edl_sync_entity_scripts(%{sqlite: s}, entries),
    do: SQLite.edl_sync_entity_scripts(s, entries)

  @impl true
  def edl_deleted_names(%{sqlite: s}), do: SQLite.edl_deleted_names(s)
  @impl true
  def edl_put_deleted_name(%{sqlite: s}, name, eid),
    do: SQLite.edl_put_deleted_name(s, name, eid)

  @impl true
  def edl_delete_deleted_name(%{sqlite: s}, name), do: SQLite.edl_delete_deleted_name(s, name)
  @impl true
  def edl_values(%{sqlite: s}, eid), do: SQLite.edl_values(s, eid)
  @impl true
  def edl_replace_values(%{sqlite: s}, eid, values), do: SQLite.edl_replace_values(s, eid, values)
end

defmodule OdgnEcs.CorpusBackends do
  @moduledoc false
  # The storage backends the shared corpus runs against. Each runner repeats
  # its suites once per backend, so a new backend joins the corpus by being
  # added to `names/0`.

  @doc "The backends' names."
  def names, do: ["sqlite", "portable"]

  @doc "Opens a fresh, empty World on the backend."
  def open("sqlite"), do: OdgnEcs.open(":memory:")
  def open("portable"), do: OdgnEcs.open(":memory:", backend: OdgnEcs.PortableBackend)
end

ExUnit.start()
