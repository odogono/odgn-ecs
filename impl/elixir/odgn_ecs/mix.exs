defmodule OdgnEcs.MixProject do
  use Mix.Project

  @version "0.5.0"
  @source "https://github.com/odogono/odgn-ecs"

  def project do
    [
      app: :odgn_ecs,
      version: @version,
      elixir: "~> 1.18",
      start_permanent: Mix.env() == :prod,
      description:
        "An entity-component store with EDL, transactional Steps, Systems and durable timers.",
      package: package(),
      source_url: @source,
      deps: deps()
    ]
  end

  def application do
    [
      mod: {OdgnEcs.Application, []},
      extra_applications: [:logger]
    ]
  end

  defp deps do
    [{:nimble_parsec, "~> 1.4"}, {:telemetry, "~> 1.2"}]
  end

  defp package do
    [
      licenses: ["MIT"],
      links: %{"GitHub" => @source},
      files: ~w(lib examples mix.exs README.md EDL.md ENGINE.md MNESIA.md LICENSE)
    ]
  end
end
