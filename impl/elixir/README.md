# The Elixir libraries

| Project | Contents | Dependencies | Release |
| --- | --- | --- | --- |
| [`odgn_ecs`](odgn_ecs) | Store, EDL, engine, memory, Mnesia and multi-node routing (`OdgnEcs.Router`) | `nimble_parsec`, `telemetry` (`:mnesia` is optional and started by the Host) | Hex |
| [`odgn_ecs_sqlite`](odgn_ecs_sqlite) | Optional SQLite backend and World file format | `odgn_ecs`, `exqlite` | Hex |
| [`odgn_ecs_talk`](odgn_ecs_talk) | NorthTalk Host Adapter | `odgn_ecs`, NorthTalk | Git |

Each project builds and tests with Mix alone. Run `mix deps.get` and `mix test` in any of their directories.

To generate Host Manifests in a build script or CI, use the optional [`ecs-talk manifest` command](../ts/ecs-talk-tools) on Node.js or Bun. For a Mix-only workflow call `OdgnEcsTalk.Manifests.generate/2` directly.

## Using this checkout

```elixir
{:odgn_ecs, path: ".../impl/elixir/odgn_ecs", override: true},
{:odgn_ecs_sqlite, path: ".../impl/elixir/odgn_ecs_sqlite"},
{:odgn_ecs_talk, path: ".../impl/elixir/odgn_ecs_talk"}
```

For in-memory Worlds only, omit `odgn_ecs_sqlite`. For a World without Scripts, omit the adapter and the override. Remove any separate `odgn_edl` and `odgn_ecs_engine` dependencies when upgrading. The core now supplies both modules.

## Releases

The [0.1.0 release](../../docs/release.md#010-2026-12-15) used separate packages. Starting with the next release, install the core and optional SQLite package from Hex and optionally add the adapter from the matching Git tag, with `subdir: "impl/elixir/odgn_ecs_talk"`. The adapter installs `north_talk` from Hex.

The adapter uses its sibling core by path in this workspace and resolves it from Hex for consumers or when `ODGN_ECS_DEPS=release` is set. `bun run check:northtalk` verifies that the Hex release tag and the TypeScript adapter’s npm dependency point to the same NorthTalk commit.

## Rehearsing a release

Run `sh tools/elixir/rehearse.sh` from the repository root after committing. It builds the core and SQLite packages from HEAD and serves them from a temporary signed Hex registry. A clean consumer builds a World from EDL and runs a Step without NorthTalk. Separate consumers reopen a SQLite file and run the adapter on each backend. Each adapter consumer installs the adapter from a local Git mirror, resolves the core from Hex and runs a Script that sets a durable timer.

The rehearsal needs Mix, Git, OpenSSL, network access for NorthTalk and the dependencies in your Hex cache from `mix deps.get`.

## Upgrades

The libraries read the World layouts that came before them:

- **`talk_timer` entities:** `OdgnEcsEngine.Tables.ensure/1` moves the old ones into the engine's tables.
- **`edl_definition_name` records:** `OdgnEdl` moves them into Definition names.

Their tests keep both upgrades working. Module names are unchanged from Hero World.
