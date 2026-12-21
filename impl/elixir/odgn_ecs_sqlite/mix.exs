defmodule OdgnEcsSqlite.MixProject do
  use Mix.Project

  @version "0.5.0"
  @source "https://github.com/odogono/odgn-ecs"

  def project do
    [
      app: :odgn_ecs_sqlite,
      version: @version,
      elixir: "~> 1.18",
      start_permanent: Mix.env() == :prod,
      description: "SQLite storage backend and SQL helpers for odgn_ecs.",
      package: package(),
      source_url: @source,
      deps: deps()
    ]
  end

  def application, do: [extra_applications: [:logger]]

  defp deps do
    [
      sibling(:odgn_ecs),
      {:exqlite, "~> 0.27"}
    ]
  end

  defp package do
    [
      licenses: ["MIT"],
      links: %{"GitHub" => @source},
      files: ~w(lib mix.exs README.md LICENSE)
    ]
  end

  defp sibling(app) do
    if local?(), do: {app, path: "../#{app}"}, else: released(app)
  end

  defp local? do
    System.get_env("ODGN_ECS_DEPS") != "release" and
      File.dir?(Path.expand("../odgn_ecs", __DIR__)) and
      (Mix.Project.get() == nil or ours?(Mix.Project.project_file()))
  end

  defp ours?(project_file) do
    with {:ok, %{inode: i, major_device: d}} <- File.stat(Path.expand("../..", project_file)),
         {:ok, %{inode: ^i, major_device: ^d}} <- File.stat(Path.expand("..", __DIR__)),
         do: true,
         else: (_ -> false)
  end

  defp released(app), do: {app, "~> #{@version}"}
end
