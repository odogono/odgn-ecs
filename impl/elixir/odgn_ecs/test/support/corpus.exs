defmodule OdgnEcs.Corpus do
  @moduledoc false
  # The shared cases in corpus/ (corpus/README.md). A missing or empty suite,
  # or a file without cases, fails compilation rather than testing nothing.

  @dir Path.expand("../../../../../corpus", __DIR__)

  def with_world(backend, run) do
    {:ok, world} = OdgnEcs.CorpusBackends.open(backend)

    try do
      run.(world)
    after
      OdgnEcs.close(world)
    end
  end

  def with_destination(backend, run) do
    {:ok, world} =
      if function_exported?(OdgnEcs.CorpusBackends, :open_destination, 1) do
        apply(OdgnEcs.CorpusBackends, :open_destination, [backend])
      else
        OdgnEcs.CorpusBackends.open(backend)
      end

    try do
      run.(world)
    after
      OdgnEcs.close(world)
    end
  end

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
