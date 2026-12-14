# ODGN ECS

An entity-component store on SQLite, in TypeScript and Elixir. A World written by one implementation opens in the other.

Use as much of it as you need:

- **The store:** entities, Component Definitions, queries, transactions, change sets and Systems, on Bun's SQLite, sqlite-wasm in the browser, or Elixir with `exqlite`.
- **EDL:** describe a World in text, Build it, and Migrate it when the text changes, keeping what play has done.
- **Scripting:** a [NorthTalk](https://github.com/odogono/odgn-talk) Host Adapter, so atoms and entities can have Scripts.
- **The engine:** Steps, Deliveries, World time, durable timers and Waiting inputs, driven by your Host's clock.

> **Status:** being extracted from [Hero World](https://github.com/odogono/hero-world) for a first release, 0.1.0. See [the plan](docs/plans/ecs-extraction.md). Nothing is published yet, and the package names below are the ones the release will use.

## Packages

| Part | TypeScript | Elixir |
| --- | --- | --- |
| Store | [`@odgn/ecs`](impl/ts/ecs), with EDL as `@odgn/ecs/edl` | [`odgn_ecs`](impl/elixir/odgn_ecs) |
| EDL | (in `@odgn/ecs`) | [`odgn_edl`](impl/elixir/odgn_edl) |
| NorthTalk adapter | [`@odgn/ecs-talk`](impl/ts/ecs-talk) | [`odgn_ecs_talk`](impl/elixir/odgn_ecs_talk) |
| Engine | [`@odgn/ecs-engine`](impl/ts/ecs-engine) | [`odgn_ecs_engine`](impl/elixir/odgn_ecs_engine) |

The store needs neither NorthTalk nor the engine.

## Quick start: the store alone

### TypeScript, with Bun

```ts
import { defineComponent, s } from '@odgn/ecs/component';
import { createWorld } from '@odgn/ecs/world';

const position = defineComponent({
  id: 'position',
  schema: { x: s.int(), y: s.int() }
});

const world = await createWorld([position], { path: 'world.db' });
world.create({ position: { x: 1, y: 2 } });
world.create({ position: { x: 5, y: 0 } });
world.flush();

world.queryAll({ where: [['position', 'x', '<', 3]], with: ['position'] });
// one entity, with position { x: 1, y: 2 }
```

The API, and how changes and `flush` behave, are in [`impl/ts/ecs/docs/api.md`](impl/ts/ecs/docs/api.md).

### Elixir

```elixir
alias OdgnEcs.{Column, Component}

{:ok, world} = OdgnEcs.open("world.db")

{:ok, world} =
  OdgnEcs.define(world, %Component{
    name: "position",
    columns: [%Column{name: "x", type: :int}, %Column{name: "y", type: :int}]
  })

{:ok, a} = OdgnEcs.create(world)
:ok = OdgnEcs.put(world, a, "position", %{"x" => 1, "y" => 2})

OdgnEcs.select(world, ["position"], where: [{"position", "x", :<, 3}])
# [{1, %{"position" => %{"x" => 1, "y" => 2}}}]
```

Until the release, install from a checkout:

- **TypeScript:** `bun run pack` writes the three packages, as npm will publish them, to `dist/packages/`. `bun add <path>/dist/packages/odgn-ecs-0.1.0.tgz` (the tarball of `@odgn/ecs`) installs one.
- **Elixir:** depend by path: `{:odgn_ecs, path: ".../impl/elixir/odgn_ecs"}`. [`impl/elixir`](impl/elixir/README.md) shows how the release will install, the store and EDL from Hex, the adapter and engine by Git, and `sh tools/elixir/rehearse.sh` rehearses it.

Each TypeScript package is ESM with declarations, for Bun and for browser bundlers. A browser bundle needs sqlite-wasm's two files beside it ([`impl/ts/ecs`](impl/ts/ecs/README.md#databases)).

## The repository

| Path | What |
| --- | --- |
| [`impl/ts/`](impl/ts) | the TypeScript packages, in a Bun workspace |
| [`impl/elixir/`](impl/elixir) | the four Mix projects, each buildable with Mix alone |
| [`impl/go/`](impl/README.md) | reserved for a future Go implementation |
| [`spec/`](spec) | the written rules every implementation follows |
| [`corpus/`](corpus) | the language-neutral cases every implementation runs |
| [`examples/`](examples) | programs built on the libraries: [Arcade](examples/arcade) |
| [`bench/`](bench) | benchmarks |
| [`tools/`](tools) | checks and release scripts |
| [`docs/adr/`](docs/adr) and [`GLOSSARY.md`](GLOSSARY.md) | decisions and terms |
| [`docs/import/`](docs/import/hero-world.md) | how the code and its history came from Hero World |

A change to shared behaviour updates the rule, the corpus and every implementation in one PR ([ADR 0001](docs/adr/0001-shared-behaviour-changes-every-implementation-in-one-pr.md)).

## Developing

You need [Bun](https://bun.sh) 1.4, and Elixir 1.18 or later with Mix. Each language can be worked on without the other.

```sh
bun run setup              # bun install, then mix deps.get in each Mix project
bun run check              # everything: TypeScript, then Elixir
bun run check:ts           # lint, format, typecheck and tests of the TypeScript packages
bun run check:elixir       # format, warnings-as-errors compile and tests of each Mix project
bun run check:northtalk    # the NorthTalk pins agree (asks the npm registry)
bun run check:packages     # pack the TypeScript packages and use them from outside the workspace

cd impl/elixir/odgn_ecs && mix deps.get && mix test   # one Mix project, without Bun
```

[`docs/agents/checks.md`](docs/agents/checks.md) has the details. Commits and changelog fragments follow [`docs/agents/commits.md`](docs/agents/commits.md).

## Licence

MIT, © 2025–2026 Alex Veenendaal. See [LICENSE](LICENSE). This code began in [Hero World](https://github.com/odogono/hero-world), and its history came with it.
