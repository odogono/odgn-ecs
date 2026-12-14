#!/bin/sh
# Checks the baseline two ways, reading files with tools/dump.ts only:
#
#   1. every expected World in worlds/ is there, with its .db and its .json,
#      and the .db still dumps to the .json;
#   2. regenerating everything from this checkout (generate.sh) gives the
#      same Worlds, logs and Arcade fingerprint as worlds/.
#
# A missing file fails either check, so an incomplete copy can't pass.
#
#   sh spec/ecs-baseline/verify.sh            both
#   sh spec/ecs-baseline/verify.sh --files    only 1, which needs only Bun
set -eu

here=$(cd "$(dirname "$0")" && pwd)
worlds="$here/worlds"
dump="$here/tools/dump.ts"

# Each World is a .db with its dump; the other files are the generators' logs
WORLDS="bun-played bun-migrated elixir-played elixir-migrated browser-played browser-migrated mua-local-save"
OTHERS="bun-log.json elixir-log.json browser-log.json mua-local-log.json arcade.json"

failed=0
fail() {
  echo "$1" >&2
  failed=1
}

# A Local World's World time follows the wall clock
mask_for() {
  [ "$1" = mua-local-save ] && echo "--mask ecs_engine_meta.value" || true
}

# 1. the committed files
for name in $WORLDS; do
  db="$worlds/$name.db"
  expected="$worlds/$name.json"
  [ -f "$db" ] || { fail "missing $db"; continue; }
  [ -f "$expected" ] || { fail "missing $expected"; continue; }
  # shellcheck disable=SC2046
  bun "$dump" $(mask_for "$name") --check "$db" "$expected" || failed=1
done
for file in $OTHERS; do
  [ -f "$worlds/$file" ] || fail "missing $worlds/$file"
done

# 2. a fresh generation from this checkout
if [ "${1:-}" != --files ]; then
  fresh=$(mktemp -d "${TMPDIR:-/tmp}/ecs-baseline-XXXXXX")
  sh "$here/generate.sh" "$fresh" >/dev/null
  for name in $WORLDS; do
    if [ ! -f "$fresh/$name.db" ]; then
      fail "generate.sh made no $name.db"
      continue
    fi
    # the regenerated World, dumped afresh, against the committed dump
    # shellcheck disable=SC2046
    if bun "$dump" $(mask_for "$name") --check "$fresh/$name.db" "$worlds/$name.json" >/dev/null; then
      echo "regenerated $name.db matches"
    else
      fail "regenerated $name.db differs from $name.json"
    fi
  done
  for file in $OTHERS; do
    if [ ! -f "$fresh/$file" ]; then
      fail "generate.sh made no $file"
    elif cmp -s "$worlds/$file" "$fresh/$file"; then
      echo "regenerated $file matches"
    else
      fail "regenerated $file differs:"
      diff "$worlds/$file" "$fresh/$file" | head -20 >&2 || true
    fi
  done
  rm -rf "$fresh"
fi

[ "$failed" = 0 ] || exit 1
echo "the baseline holds"
