#!/bin/sh
# Runs each Mix project's checks: deps, format, a warnings-as-errors compile
# and the tests (docs/agents/checks.md). Without Mix it fails rather than
# pass having checked nothing; set CHECK_ELIXIR_SKIP=1 to skip it on purpose,
# as on a machine or CI job with only Bun.
set -e
[ -z "$CHECK_ELIXIR_SKIP" ] || { echo 'check:elixir: CHECK_ELIXIR_SKIP is set, skipping' >&2; exit 0; }
command -v mix >/dev/null 2>&1 || {
  echo 'check:elixir: mix not found. Install Elixir, or set CHECK_ELIXIR_SKIP=1 to skip the Elixir checks.' >&2
  exit 1
}
root=$(cd "$(dirname "$0")/../.." && pwd)
sh "$root/tools/elixir/deps.sh"
for dir in "$root"/impl/elixir/*/; do
  [ -f "$dir/mix.exs" ] || continue
  name=$(basename "$dir")
  echo "== $name" >&2
  (
    cd "$dir"
    mix format --check-formatted
    mix compile --warnings-as-errors >/dev/null
    mix test
    if [ "$name" = "odgn_ecs" ]; then
      mix run -e '
        false = Code.ensure_loaded?(:mnesia)
        {:ok, w} = OdgnEcs.open()
        {:ok, _} = OdgnEcs.create(w)
        :ok = OdgnEcs.close(w)
        {:error, %OdgnEcs.Error{kind: :unavailable_backend}} = OdgnEcs.open(backend: OdgnEcs.Mnesia)
        false = Code.ensure_loaded?(:mnesia)
      '
      mix run examples/mnesia_single_node.exs >/dev/null
      mix run examples/mnesia_multi_node.exs >/dev/null
      mix run examples/mnesia_replicated_failover.exs >/dev/null
    fi
    if [ "$name" = "odgn_ecs_talk" ]; then
      MIX_ENV=prod mix compile --warnings-as-errors >/dev/null
      MIX_ENV=prod mix run -e '
        false = Code.ensure_loaded?(OdgnEcs.SQLite)
        {:ok, w} = OdgnEcs.open()
        {:ok, w} = OdgnEcs.define(w, hd(OdgnEcsTalk.components()))
        {:ok, talk} = OdgnEcsTalk.start(w)
        engine = OdgnEcsEngine.new(w, adapter: talk)
        {{:ok, %{changes: []}}, _} = OdgnEcsEngine.step(engine, [], at: 100)
      '
    fi
  )
done
