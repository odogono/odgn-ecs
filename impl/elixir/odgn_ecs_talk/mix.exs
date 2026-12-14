defmodule OdgnEcsTalk.MixProject do
  use Mix.Project

  @version "0.1.0"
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
  # is pinned to the commit @northtalk/ts 0.7.0 was released from, which
  # odgn-ecs-talk uses too (ADR 0021). It has reactor-v0.24.0, Host Commands and
  # Library declarations (odogono/odgn-talk#1993) and `send_request/4` (#2052).
  defp deps do
    [
      sibling(:odgn_ecs),
      sibling(:odgn_edl),
      {:north_talk,
       github: "odogono/odgn-talk",
       sparse: "impl/elixir",
       ref: "5bae9a9938925d7609476726b4cc8b5acd33277e"}
    ]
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
end
