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
  # project is itself a dependency, from Hex or Git, and when
  # ODGN_ECS_DEPS=release, which is how a release is built and rehearsed
  # (impl/elixir/README.md).
  defp sibling(app) do
    if local?(), do: {app, path: "../#{app}"}, else: released(app)
  end

  defp local? do
    System.get_env("ODGN_ECS_DEPS") != "release" and
      File.dir?(Path.expand("../odgn_ecs", __DIR__)) and
      "deps" not in Path.split(__DIR__)
  end

  # The store and EDL are on Hex. The adapter and engine depend on NorthTalk
  # by Git, which Hex doesn't allow, so they come from this repository's
  # release tag; ODGN_ECS_GIT points that at a mirror to rehearse a release.
  defp released(app) when app in [:odgn_ecs, :odgn_edl], do: {app, "~> #{@version}"}

  defp released(app),
    do:
      {app,
       git: System.get_env("ODGN_ECS_GIT", "#{@source}.git"),
       tag: "v#{@version}",
       subdir: "impl/elixir/#{app}"}

  defp package do
    [
      licenses: ["MIT"],
      links: %{"GitHub" => @source},
      files: ~w(lib mix.exs README.md LICENSE)
    ]
  end
end
