#!/bin/sh
# Rehearse the core from Hex, then the adapter from the same release tag.
# Use a throwaway registry and Git mirror unless PUBLIC is set.
#   sh tools/elixir/rehearse.sh            rehearses HEAD
#   KEEP=1 sh tools/elixir/rehearse.sh     keeps the throwaway directory
#   PUBLIC=1 sh tools/elixir/rehearse.sh   after publishing: run consumers
#                                          with the packages from hex.pm and
#                                          the v<version> tag from GitHub
#
# It needs Mix, Git and OpenSSL, and network access for NorthTalk's
# reactor; Bun isn't involved. Commit first: it rehearses HEAD.
set -eu

# A git hook can export GIT_DIR and others, and GIT_DIR overrides -C, which
# would put the mirror's tag below in this repository; clear them all
for var in $(env | sed -n 's/^\(GIT_[A-Za-z0-9_]*\)=.*/\1/p'); do unset "$var"; done

root=$(cd "$(dirname "$0")/../.." && pwd)
version=$(sed -n 's/^  @version "\(.*\)"$/\1/p' "$root/impl/elixir/odgn_ecs/mix.exs")
# the adapter's NorthTalk pin, which check:northtalk keeps in step
northtalk=$(sed -n 's/^ *{:north_talk, "== \([0-9.]*\)".*/\1/p' "$root/impl/elixir/odgn_ecs_talk/mix.exs")
[ -n "$version" ] && [ -n "$northtalk" ] || { echo "can't read the version or NorthTalk pin" >&2; exit 1; }
port=${PORT:-48731}
work=$(mktemp -d "${TMPDIR:-/tmp}/odgn-ecs-rehearse-XXXXXX")
server=""

cleanup() {
  [ -n "$server" ] && kill "$server" 2>/dev/null || true
  if [ -n "${KEEP:-}" ]; then echo "kept $work"; else rm -rf "$work"; fi
}
trap cleanup EXIT

say() { printf '== %s\n' "$*"; }
fail() { printf 'FAIL %s\n' "$*" >&2; exit 1; }

[ -n "${PUBLIC:-}" ] || [ -z "$(git -C "$root" status --porcelain -- impl/elixir)" ] ||
  fail "impl/elixir has uncommitted changes; the rehearsal uses HEAD"
commit=$(git -C "$root" rev-parse HEAD)
say "rehearsing $version at $commit in $work"

# Everything Hex keeps goes here, so hexpm can be pointed at the rehearsal
export HEX_HOME="$work/hex"
mkdir -p "$HEX_HOME"

if [ -n "${PUBLIC:-}" ]; then
  # After publishing: the packages from hex.pm, and the release tag from
  # GitHub, as a stranger gets them
  commit=$(git -C "$root" rev-parse "v$version^{commit}") ||
    fail "there is no v$version tag here; fetch the tags first"
  export adapter_git="https://github.com/odogono/odgn-ecs.git"
  say "installing the published $version, tagged at $commit"
else
  # -- 1. The Hex packages --------------------------------------------------------

  registry="$work/registry"
  mkdir -p "$registry/tarballs"
  openssl genrsa -out "$work/key.pem" 2048 2>/dev/null
  openssl rsa -in "$work/key.pem" -pubout -out "$work/public.pem" 2>/dev/null

  # the third-party packages the libraries, and NorthTalk, need: the Hex
  # entries in every project's lock, from the local cache
  cache="${HEX_CACHE:-$HOME/.hex/packages/hexpm}"
  cat "$root"/impl/elixir/*/mix.lock |
    sed -n 's/^ *"[a-z_]*": {:hex, :\([a-z_]*\), "\([^"]*\)".*/\1-\2/p' | sort -u |
    while read -r pkg; do
      [ -f "$cache/$pkg.tar" ] ||
        fail "$pkg isn't in $cache; run mix deps.get in impl/elixir first"
      cp "$cache/$pkg.tar" "$registry/tarballs/"
    done

  build_registry() {
    (cd "$work" && mix hex.registry build "$registry" --name hexpm \
      --private-key "$work/key.pem" >/dev/null)
  }

  for app in odgn_ecs odgn_ecs_sqlite; do
    file="$app-$version.tar"
    if [ -n "${REHEARSAL_HEX_DIR:-}" ]; then
      cp "$REHEARSAL_HEX_DIR/$file" "$registry/tarballs/"
    else
      say "building $app $version for Hex"
      mkdir -p "$work/build"
      git -C "$root" archive "$commit" "impl/elixir/$app" | tar -x -C "$work/build"
      (cd "$work/build/impl/elixir/$app" &&
        ODGN_ECS_DEPS=release mix hex.build --output "$registry/tarballs/$file" >/dev/null) ||
        fail "Hex wouldn't build $app"
    fi
  done

  build_registry
  cd "$work"
  erl -noshell -eval "
    inets:start(),
    {ok, _} = inets:start(httpd, [{port, $port}, {server_name, \"localhost\"},
      {server_root, \"$work\"}, {document_root, \"$registry\"},
      {bind_address, {127,0,0,1}}]),
    timer:sleep(infinity)." &
  server=$!
  sleep 1
  mix hex.repo set hexpm --url "http://localhost:$port" --public-key "$work/public.pem" >/dev/null

  # -- 2. The Git mirror ------------------------------------------------------------

  say "mirroring the repository with a local v$version tag"
  git clone -q --mirror "$root" "$work/odgn-ecs.git"
  git -C "$work/odgn-ecs.git" tag -f "v$version" "$commit" >/dev/null
  export adapter_git="file://$work/odgn-ecs.git"
fi

# -- Consumers --------------------------------------------------------------------

# consumer <name> <deps> <script> [<project options>]
consumer() {
  name=$1 deps=$2 script=$3 options=${4:-}
  dir="$work/$name"
  mkdir -p "$dir/lib"
  cat > "$dir/mix.exs" <<EOF
defmodule Consumer.MixProject do
  use Mix.Project
  def project, do: [app: :consumer, version: "0.0.0", ${options}deps: [$deps]]
end
EOF
  printf '%s\n' "$script" > "$dir/run.exs"
  (cd "$dir" && { mix deps.get >/dev/null 2>&1 || mix deps.get >/dev/null; } &&
    mix run run.exs) || fail "$name"
}

lock_has() { grep -q "$2" "$work/$1/mix.lock"; }

say "installing odgn_ecs alone from Hex in a new project"
consumer core '{:odgn_ecs, "~> '"$version"'"}' '
alias OdgnEcs.{Column, Component}
{:ok, w} = OdgnEcs.open()
{:ok, w} = OdgnEcs.define(w, %Component{name: "position", columns: [%Column{name: "x", type: :int}]})
{:ok, w} = OdgnEdl.build(w, "entity a { position { x: 1 } }\nentity b { position { x: 5 } }")
[{_, %{"position" => %{"x" => 1}}}] = OdgnEcs.select(w, ["position"], where: [{"position", "x", :<, 3}])
{{:ok, %{world_time: 5}}, _} = OdgnEcsEngine.step(OdgnEcsEngine.new(w), [], at: 5)
IO.puts("store, EDL and engine ok")'
lock_has core '"odgn_ecs": {:hex, :odgn_ecs, "'"$version"'"' || fail "odgn_ecs did not come from Hex"
for absent in exqlite odgn_ecs_sqlite north_talk odgn_ecs_talk odgn_ecs_engine odgn_edl; do
  lock_has core "\"$absent\"" && fail "odgn_ecs installed $absent"
done

say "installing odgn_ecs_talk from the v$version tag"
adapter="{:odgn_ecs_talk, git: \"$adapter_git\", tag: \"v$version\", subdir: \"impl/elixir/odgn_ecs_talk\"}"
sqlite="{:odgn_ecs_sqlite, \"== $version\"}"
consumer sqlite "$sqlite" '
{:ok, w} = OdgnEcs.open("test.db")
{:ok, id} = OdgnEcs.create(w)
:ok = OdgnEcs.close(w)
{:ok, w} = OdgnEcs.open("test.db")
true = OdgnEcs.exists?(w, id)
:ok = OdgnEcs.close(w)'
lock_has sqlite '"north_talk"' && fail "SQLite installed NorthTalk"

engine_test='
alias OdgnEcsEngine.Delivery
{:ok, w} = OdgnEcs.open(System.get_env("SQLITE_PATH"))
w = Enum.reduce(OdgnEcsTalk.components() ++ OdgnEdl.components(), w, fn c, w -> elem(OdgnEcs.define(w, c), 1) end)
{:ok, w} = OdgnEdl.build(w, "atom bell {}\nentity tower: bell {}")
{:ok, talk} = OdgnEcsTalk.start(w, capabilities: [&OdgnEcsTalk.Timers.capability/1])
:ok = OdgnEcsTalk.load_atom_script(talk, "bell", """
on arm secs
  ask clock for now
  tell timer to schedule "bell", it + secs * 1 s, "ring", [secs]
end arm
""")
engine = OdgnEcsEngine.new(w, talk, world_time: 0)
tower = OdgnEdl.entity_named(w, "tower")
{{:ok, _}, _} = OdgnEcsEngine.step(engine, [%Delivery{to: tower, message: "arm", args: [5]}], at: 1000)
[_timer] = OdgnEcsEngine.Timers.all(w)
IO.puts("engine ok")'
unset SQLITE_PATH
consumer engine "$adapter" "$engine_test" 'deps_path: "vendor", '
for absent in exqlite odgn_ecs_sqlite; do
  lock_has engine "\"$absent\"" && fail "the memory adapter installed $absent"
done
SQLITE_PATH=:memory: consumer full "$sqlite, $adapter" "$engine_test"
for project in sqlite full; do
  lock_has "$project" '"odgn_ecs_sqlite": {:hex, :odgn_ecs_sqlite, "'"$version"'"' || fail "$project did not use SQLite from Hex"
  lock_has "$project" '"odgn_ecs": {:hex, :odgn_ecs, "'"$version"'"' || fail "$project did not use the matching core"
done

talk_rev=$(sed -n 's/^ *"odgn_ecs_talk": {:git, "[^"]*", "\([0-9a-f]*\)".*/\1/p' "$work/engine/mix.lock")
[ "$talk_rev" = "$commit" ] || fail "the adapter ($talk_rev) is not at $commit"
lock_has engine '"odgn_ecs": {:hex, :odgn_ecs, "'"$version"'"' || fail "the adapter did not resolve odgn_ecs from Hex"
lock_has engine "\"north_talk\": {:hex, :north_talk, \"$northtalk\"" ||
  fail "NorthTalk isn't at $northtalk"
say "ok: the adapter at $commit, ECS from Hex, NorthTalk at $northtalk"
say "the release rehearsal passed"
