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
  )
done
