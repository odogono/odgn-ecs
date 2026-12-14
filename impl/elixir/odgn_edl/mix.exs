defmodule OdgnEdl.MixProject do
  use Mix.Project

  @version "0.1.0"
  @source "https://github.com/odogono/odgn-ecs"

  def project do
    [
      app: :odgn_edl,
      version: @version,
      elixir: "~> 1.18",
      start_permanent: Mix.env() == :prod,
      description:
        "EDL for odgn_ecs: describe a World in text, Build it, and Migrate it when the text changes, keeping what play has done.",
      package: package(),
      source_url: @source,
      deps: deps()
    ]
  end

  def application, do: [extra_applications: [:logger]]

  defp deps do
    [{:nimble_parsec, "~> 1.4"}, sibling(:odgn_ecs)]
  end

  # The sibling libraries come from this checkout, by path, while you
  # develop in it, and from their releases everywhere else: when this
  # project is itself a dependency, and when ODGN_ECS_DEPS=release, which is
  # how a release is built and rehearsed (impl/elixir/README.md).
  defp sibling(app) do
    if local?(), do: {app, path: "../#{app}"}, else: released(app)
  end

  defp local? do
    System.get_env("ODGN_ECS_DEPS") != "release" and
      File.dir?(Path.expand("../odgn_ecs", __DIR__)) and
      (Mix.Project.get() == nil or ours?(Mix.Project.project_file()))
  end

  # Mix.Project.get/0 is nil while Mix loads the project it was run in, and
  # is that project while Mix loads its dependencies, whatever its deps_path.
  # The siblings are local only when that project is one of them. Compared
  # by inode, as Mix's paths and __DIR__ can differ through symlinks.
  defp ours?(project_file) do
    with {:ok, %{inode: i, major_device: d}} <- File.stat(Path.expand("../..", project_file)),
         {:ok, %{inode: ^i, major_device: ^d}} <- File.stat(Path.expand("..", __DIR__)),
         do: true,
         else: (_ -> false)
  end

  # The store and EDL, this project's only siblings, are on Hex.
  defp released(app), do: {app, "~> #{@version}"}

  defp package do
    [
      licenses: ["MIT"],
      links: %{"GitHub" => @source},
      files: ~w(lib mix.exs README.md LICENSE)
    ]
  end
end
