defmodule OdgnEcsTalk.MixProject do
  use Mix.Project

  @version "0.3.0"
  @source "https://github.com/odogono/odgn-ecs"

  def project do
    [
      app: :odgn_ecs_talk,
      version: @version,
      elixir: "~> 1.18",
      start_permanent: Mix.env() == :prod,
      description: "A NorthTalk Host Adapter for an odgn_ecs World.",
      source_url: @source,
      deps: deps()
    ]
  end

  def application, do: [extra_applications: [:logger]]

  # NorthTalk's Elixir Host isn't on Hex yet (odogono/odgn-talk#1983), so it
  # is pinned to the commit @northtalk/ts 0.18.0 was released from, which
  # @odgn/ecs-talk uses too. It includes Target retirement (odogono/odgn-talk#2573)
  # and causal-work cancellation by root (odogono/odgn-talk#2596).
  defp deps do
    [
      sibling(:odgn_ecs),
      sibling(:odgn_ecs_sqlite, only: [:dev, :test]),
      {:north_talk,
       github: "odogono/odgn-talk",
       sparse: "impl/elixir",
       ref: "21f8870a481a7d3d236d02eb89223957eb3fdbf0"}
    ]
  end

  # The ECS library comes from this checkout, by path, while you
  # develop in it, and from its release everywhere else: when this
  # project is itself a dependency, and when ODGN_ECS_DEPS=release, which is
  # how a release is built and rehearsed (impl/elixir/README.md).
  defp sibling(app, opts \\ []) do
    if local?(), do: {app, [{:path, "../#{app}"} | opts]}, else: released(app, opts)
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

  # The ECS package is on Hex.
  defp released(app, []), do: {app, "~> #{@version}"}
  defp released(app, opts), do: {app, "~> #{@version}", opts}
end
