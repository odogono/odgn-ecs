# The Elixir libraries

Four Mix projects, each usable on its own:

| Project | What it is | Depends on | Released on |
| --- | --- | --- | --- |
| [`odgn_ecs`](odgn_ecs) | the store | `exqlite` | Hex |
| [`odgn_edl`](odgn_edl) | EDL: parse, Build and Migrate | `odgn_ecs`, `nimble_parsec` | Hex |
| [`odgn_ecs_talk`](odgn_ecs_talk) | the NorthTalk Host Adapter | `odgn_ecs`, `odgn_edl`, NorthTalk | Git |
| [`odgn_ecs_engine`](odgn_ecs_engine) | the engine | the three above, NorthTalk, `telemetry` | Git |

The store needs neither Bun, NorthTalk nor any application. Neither does EDL.

## Installing a release

The store and EDL come from Hex:

```elixir
{:odgn_ecs, "~> 0.1.0"},
{:odgn_edl, "~> 0.1.0"}   # brings odgn_ecs with it
```

The adapter and engine depend on NorthTalk's Elixir Host by Git, and [Hex doesn't allow a Git dependency](https://hex.pm/docs/publish#dependencies) until [NorthTalk is on Hex](https://github.com/odogono/odgn-talk/issues/1983). So they come from this repository's release tag, each from its own subdirectory:

```elixir
{:odgn_ecs_engine,
 git: "https://github.com/odogono/odgn-ecs.git",
 tag: "v0.1.0",
 subdir: "impl/elixir/odgn_ecs_engine"},
{:odgn_ecs_talk,
 git: "https://github.com/odogono/odgn-ecs.git",
 tag: "v0.1.0",
 subdir: "impl/elixir/odgn_ecs_talk"}
```

The engine declares its dependency on the adapter in exactly this form, with the same URL and tag, so listing both agrees with it. Both lock to the one commit. The store and EDL come from Hex either way.

NorthTalk is pinned to `5bae9a9938925d7609476726b4cc8b5acd33277e`, the commit `@northtalk/ts` 0.7.0 was published from. The TypeScript adapter and engine depend on that release, and `bun run check:northtalk` checks that all four pins agree.

## Developing here, and the switch to releases

Each project names its siblings through `sibling/1` in its `mix.exs`. In this checkout, that's a path, `{:odgn_ecs, path: "../odgn_ecs"}`, so a change to the store is seen at once by EDL, the adapter and the engine. The same `mix.exs` names the released form, the Hex requirement or the Git tag above, everywhere else:

- **as someone's dependency**, fetched from Hex or Git. Mix is loading it for a project outside this checkout then, wherever that project keeps its dependencies, even when a Git checkout puts the siblings beside it;
- **with `ODGN_ECS_DEPS=release`** set. Building the Hex packages needs this, and so does trying the release forms here.

Nothing needs editing to switch. In a project of your own that develops against a checkout of this repository, depend on these by path. When the release is out, replace the paths with the forms above.

## Rehearsing a release

```sh
sh tools/elixir/rehearse.sh
```

[`rehearse.sh`](../../tools/elixir/rehearse.sh) installs the release exactly as a stranger would, before anything is public. It works in a throwaway directory, using the committed `HEAD`:

1. **Hex packages:** builds `odgn_ecs`, then `odgn_edl`, with `ODGN_ECS_DEPS=release`. It fails if Hex leaves a dependency out of a package, as it does a path or Git one, and checks that `odgn_edl`'s package requires `odgn_ecs`.
2. **A stand-in Hex:** serves those packages on localhost as `hexpm`, signed with a throwaway key, beside the third-party packages they need from your Hex cache. Hex sees it only through a `HEX_HOME` of its own, so your own Hex settings are left alone.
3. **A stand-in Git release:** mirrors this repository, and tags `HEAD` `v0.1.0` in the mirror only.
4. **The store alone, then EDL alone:** installs `odgn_ecs` in one new Mix project and runs it, then `odgn_edl` in another, which must bring the store with it from Hex. It checks both came from the packages, and brought no NorthTalk, adapter or engine.
5. **The full engine:** installs the engine and adapter from the mirror's tag in another project, which keeps its dependencies in `vendor/`, not `deps/`, and runs a Step that sets a durable timer. It checks both are at `HEAD`, the store and EDL came from the Hex packages, and NorthTalk is at the adapter's pin.

It needs Mix, Git, OpenSSL, network access for NorthTalk, and `mix deps.get` already run in each project (`bun run setup`), so the Hex cache holds the third-party packages.

## Upgrades

The libraries read the World layouts that came before them:

- **`talk_timer` entities:** `OdgnEcsEngine.Tables.ensure/1` moves the old ones into the engine's tables.
- **`edl_definition_name` records:** `OdgnEdl` moves them into Definition names.

Their tests keep both upgrades working. Module names are unchanged from Hero World.
