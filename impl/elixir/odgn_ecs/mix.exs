defmodule OdgnEcs.MixProject do
  use Mix.Project

  @version "0.2.0"
  @source "https://github.com/odogono/odgn-ecs"

  def project do
    [
      app: :odgn_ecs,
      version: @version,
      elixir: "~> 1.18",
      start_permanent: Mix.env() == :prod,
      description:
        "An entity-component store on SQLite with EDL, transactional Steps, Systems and durable timers.",
      package: package(),
      source_url: @source,
      deps: deps()
    ]
  end

  def application, do: [extra_applications: [:logger]]

  defp deps do
    [{:exqlite, "~> 0.27"}, {:nimble_parsec, "~> 1.4"}, {:telemetry, "~> 1.2"}]
  end

  defp package do
    [
      licenses: ["MIT"],
      links: %{"GitHub" => @source},
      files: ~w(lib mix.exs README.md EDL.md ENGINE.md LICENSE)
    ]
  end
end
