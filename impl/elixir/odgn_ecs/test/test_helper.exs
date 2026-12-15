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

defmodule OdgnEcs.CorpusBackends do
  @moduledoc false
  # The storage backends the shared corpus runs against. Each runner repeats
  # its suites once per backend, so a new backend joins the corpus by being
  # added to `names/0`. The functions here are the ones the store doesn't yet
  # offer in its own terms.

  @doc "The backends' names."
  def names, do: ["sqlite"]

  @doc "Opens a fresh, empty World on the backend."
  def open("sqlite"), do: OdgnEcs.open(":memory:")

  @doc "Every entity in the World, in ascending id order."
  def entities("sqlite", world) do
    for [eid] <- OdgnEcs.SQL.all!(world.conn, "SELECT eid FROM entities ORDER BY eid"), do: eid
  end
end

ExUnit.start()
