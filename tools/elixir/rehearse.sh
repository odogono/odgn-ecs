#!/bin/sh
# Rehearses installing the four Elixir libraries' release, before anything
# is public (impl/elixir/README.md). In a throwaway directory it:
#
#   1. builds odgn_ecs, then odgn_edl, as Hex packages, in release mode,
#      checking odgn_edl's package requires odgn_ecs from Hex;
#   2. serves them on localhost as the hexpm repository, signed with a
#      throwaway key, with the third-party packages they need from the local
#      Hex cache, to a HEX_HOME of its own;
#   3. mirrors this repository and tags the commit being rehearsed v<version>
#      there, as the release will tag it;
#   4. installs the store alone in a new Mix project, then EDL alone in
#      another, which must bring the store, and runs them, checking no
#      NorthTalk, adapter or engine came with them;
#   5. installs the engine from the mirror's tag in another, whose
#      dependencies aren't under deps/ (so the Git checkout's siblings are
#      beside the engine, and must not be used by path), checking the
#      adapter and engine resolve to the one commit, the store and EDL to the
#      Hex packages and NorthTalk to its pin, and runs a Step.
#
#   sh tools/elixir/rehearse.sh            rehearses HEAD
#   KEEP=1 sh tools/elixir/rehearse.sh     keeps the throwaway directory
#   PUBLIC=1 sh tools/elixir/rehearse.sh   after publishing: steps 4 and 5
#                                          with the packages from hex.pm and
#                                          the v<version> tag from GitHub
#
# It needs Mix, Git and OpenSSL, and network access for NorthTalk's Git
# dependency; Bun isn't involved. Commit first: it rehearses HEAD.
set -eu

root=$(cd "$(dirname "$0")/../.." && pwd)
version=$(sed -n 's/^  @version "\(.*\)"$/\1/p' "$root/impl/elixir/odgn_ecs/mix.exs")
# the adapter's NorthTalk pin, which check:northtalk keeps in step
northtalk=$(sed -n 's/^ *ref: "\([0-9a-f]*\)".*/\1/p' "$root/impl/elixir/odgn_ecs_talk/mix.exs")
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
  export ODGN_ECS_GIT="https://github.com/odogono/odgn-ecs.git"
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

  # publish <app> [<sibling>...]: builds app's package, requiring each sibling
  # from Hex. Hex refuses to build a package that would leave out a path or Git
  # dependency, so the release mode's dependencies are what this checks.
  publish() {
    app=$1
    shift
    say "building $app $version for Hex"
    rm -rf "$work/build/$app"
    mkdir -p "$work/build"
    git -C "$root" archive "$commit" "impl/elixir/$app" | tar -x -C "$work/build"
    mv "$work/build/impl/elixir/$app" "$work/build/$app"
    (
      cd "$work/build/$app"
      ODGN_ECS_DEPS=release mix hex.build --output "$registry/tarballs/$app-$version.tar" >/dev/null
    ) || fail "Hex wouldn't build $app"
    tar -xOf "$registry/tarballs/$app-$version.tar" metadata.config > "$work/metadata.config"
    for dep in "$@"; do
      erl -noshell -eval '
        {ok, Terms} = file:consult("'"$work/metadata.config"'"),
        Want = [{<<"name">>, <<"'"$dep"'">>}, {<<"requirement">>, <<"~> '"$version"'">>},
                {<<"repository">>, <<"hexpm">>}],
        Found = [R || R <- proplists:get_value(<<"requirements">>, Terms), Want -- R =:= []],
        halt(case Found of [] -> 1; _ -> 0 end).' || fail "$app's package doesn't require $dep ~> $version from Hex"
    done
    build_registry
  }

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

  publish odgn_ecs
  publish odgn_edl odgn_ecs

  # -- 2. The Git mirror ------------------------------------------------------------

  say "mirroring the repository with a local v$version tag"
  git clone -q --mirror "$root" "$work/odgn-ecs.git"
  git -C "$work/odgn-ecs.git" tag -f "v$version" "$commit" >/dev/null
  export ODGN_ECS_GIT="file://$work/odgn-ecs.git"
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

# -- 3. The store alone, then EDL alone -------------------------------------------

no_engine() {
  for absent in north_talk odgn_ecs_talk odgn_ecs_engine; do
    lock_has "$1" "\"$absent\"" && fail "$1 installed $absent"
  done
  return 0
}

say "installing odgn_ecs alone from Hex in a new project"
consumer store '{:odgn_ecs, "~> '"$version"'"}' '
alias OdgnEcs.{Column, Component}
{:ok, w} = OdgnEcs.open(":memory:")
{:ok, w} = OdgnEcs.define(w, %Component{name: "position", columns: [%Column{name: "x", type: :int}]})
{:ok, e} = OdgnEcs.create(w)
:ok = OdgnEcs.put(w, e, "position", %{"x" => 1})
[{^e, %{"position" => %{"x" => 1}}}] = OdgnEcs.select(w, ["position"])
IO.puts("store ok")'
lock_has store '"odgn_ecs": {:hex, :odgn_ecs, "'"$version"'"' || fail "odgn_ecs didn't come from Hex"
lock_has store '"odgn_edl"' && fail "the store alone installed odgn_edl"
no_engine store

say "installing odgn_edl alone from Hex in another, which must bring odgn_ecs"
consumer edl '{:odgn_edl, "~> '"$version"'"}' '
alias OdgnEcs.{Column, Component}
{:ok, w} = OdgnEcs.open(":memory:")
{:ok, w} = OdgnEcs.define(w, %Component{name: "position", columns: [%Column{name: "x", type: :int}]})
{:ok, w} = OdgnEdl.build(w, "entity a { position { x: 1 } }\nentity b { position { x: 5 } }")
[{_, %{"position" => %{"x" => 1}}}] = OdgnEcs.select(w, ["position"], where: [{"position", "x", :<, 3}])
IO.puts("EDL ok")'
lock_has edl '"odgn_edl": {:hex, :odgn_edl, "'"$version"'"' || fail "odgn_edl didn't come from Hex"
lock_has edl '"odgn_ecs": {:hex, :odgn_ecs, "'"$version"'"' || fail "odgn_edl didn't bring odgn_ecs from Hex"
no_engine edl
say "ok: the store and EDL each installed from Hex, without NorthTalk, the adapter or the engine"

# -- 4. The full engine ------------------------------------------------------------

say "installing odgn_ecs_engine from the mirror's v$version tag"
git_dep() {
  printf '{:%s, git: "%s", tag: "v%s", subdir: "impl/elixir/%s"}' "$1" "$ODGN_ECS_GIT" "$version" "$1"
}
consumer engine "$(git_dep odgn_ecs_engine), $(git_dep odgn_ecs_talk)" '
alias OdgnEcsEngine.Delivery
{:ok, w} = OdgnEcs.open(":memory:")
w = Enum.reduce(OdgnEcsTalk.components() ++ OdgnEdl.components(), w, fn c, w -> elem(OdgnEcs.define(w, c), 1) end)
{:ok, w} = OdgnEdl.build(w, "atom bell {}\nentity tower: bell {}")
{:ok, talk} = OdgnEcsTalk.start(w, capabilities: [&OdgnEcsEngine.Timers.capability/1])
:ok = OdgnEcsTalk.load_atom_script(talk, "bell", """
on arm secs
  ask clock to now
  tell timer to schedule "bell", it + secs * 1 s, "ring", [secs]
end arm
""")
engine = OdgnEcsEngine.new(w, talk, world_time: 0)
tower = OdgnEdl.entity_named(w, "tower")
{{:ok, _}, _} = OdgnEcsEngine.step(engine, [%Delivery{to: tower, message: "arm", args: [5]}], at: 1000)
[_timer] = OdgnEcsEngine.Timers.all(w)
IO.puts("engine ok")' 'deps_path: "vendor", '

talk_rev=$(sed -n 's/^ *"odgn_ecs_talk": {:git, "[^"]*", "\([0-9a-f]*\)".*/\1/p' "$work/engine/mix.lock")
engine_rev=$(sed -n 's/^ *"odgn_ecs_engine": {:git, "[^"]*", "\([0-9a-f]*\)".*/\1/p' "$work/engine/mix.lock")
[ "$talk_rev" = "$commit" ] && [ "$engine_rev" = "$commit" ] ||
  fail "the adapter ($talk_rev) and engine ($engine_rev) aren't both at $commit"
lock_has engine '"odgn_ecs": {:hex, :odgn_ecs, "'"$version"'"' || fail "the engine's odgn_ecs didn't come from Hex"
lock_has engine '"odgn_edl": {:hex, :odgn_edl, "'"$version"'"' || fail "the engine's odgn_edl didn't come from Hex"
lock_has engine "\"north_talk\": {:git, \"https://github.com/odogono/odgn-talk.git\", \"$northtalk\"" ||
  fail "NorthTalk isn't at $northtalk"
say "ok: the adapter and engine both at $commit, the store and EDL from Hex, NorthTalk at $northtalk"
say "the release rehearsal passed"
