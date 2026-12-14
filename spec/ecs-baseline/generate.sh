#!/bin/sh
# Generates every baseline World into <outdir>, with each one's logical dump
# (tools/dump.ts), and the Arcade fingerprint. README.md says what each is.
#
#   sh spec/ecs-baseline/generate.sh <outdir>
#
# Needs `bun run setup` (Bun and Mix dependencies) and Playwright's Chromium.
set -eu

out=${1:?usage: sh spec/ecs-baseline/generate.sh <outdir>}
here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/../.." && pwd)
mkdir -p "$out"
out=$(cd "$out" && pwd)

cd "$root"
bun "$here/generate/bun.ts" "$out"
(cd packages/odgn_ecs_engine && mix run "$here/generate/elixir.exs" "$out")
bun "$here/generate/browser.ts" "$out"
bun "$here/generate/arcade.ts" "$out/arcade.json"

# bun.ts dumps its own Worlds; these are the others'
for world in elixir-played elixir-migrated browser-played browser-migrated; do
  bun "$here/tools/dump.ts" "$out/$world.db" "$out/$world.json"
done
# A Local World's World time follows the wall clock
bun "$here/tools/dump.ts" --mask ecs_engine_meta.value \
  "$out/mua-local-save.db" "$out/mua-local-save.json"

echo "generated the baseline into $out"
