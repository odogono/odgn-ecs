# ODGN ECS

An entity-component store for TypeScript and Elixir. **Both languages use a pure in-memory backend by default.** The core runs without SQLite, WebAssembly or a database server. With the optional SQLite backend, either language can open a World file written by the other.

Use as much of it as you need:

- **The store:** entities, Component Definitions, queries, transactions, change sets and Systems.
- **EDL:** describe a World in text, Build it, and Migrate it when the text changes, keeping what play has done.
- **Scripting:** a [NorthTalk](https://github.com/odogono/odgn-talk) Host Adapter, so atoms and entities can have Scripts.
- **The engine:** Steps, Deliveries, World time, durable timers and Waiting inputs, driven by your Host's clock.

## Packages

| Part | TypeScript | Elixir |
| --- | --- | --- |
| Store, EDL and engine | [`@odgn/ecs`](impl/ts/ecs) | [`odgn_ecs`](impl/elixir/odgn_ecs) |
| Optional SQLite | [`@odgn/ecs-sqlite`](impl/ts/ecs-sqlite) | [`odgn_ecs_sqlite`](impl/elixir/odgn_ecs_sqlite) |
| Optional NorthTalk adapter | [`@odgn/ecs-talk`](impl/ts/ecs-talk) | [`odgn_ecs_talk`](impl/elixir/odgn_ecs_talk) |

For either language, use [`edl`](impl/ts/edl-tools) to check and format EDL and [`ecs-talk manifest`](impl/ts/ecs-talk-tools) to generate NorthTalk Host Manifests. Both commands run on Node.js and Bun.

The core runs Steps, Systems and Host timers on its own. Add the adapter when Scripts need to receive Deliveries.

See [the 0.3.0 storage migration guide](docs/storage-migration.md) before opening existing files. This layout is in the checkout. For the published 0.1.0 packages see the [release record](docs/release.md#010-2026-12-15). The [migration guide](docs/adr/0003-package-the-store-edl-and-engine-together.md) lists the import and dependency changes.

## Choosing a storage backend

The examples below use `createWorld([position])` in TypeScript and `OdgnEcs.open()` in Elixir. Each call creates a fresh, independent World. Closing it discards its state.

The TypeScript memory backend runs in Bun, Node.js and browsers. In a browser you can run it on the main thread or in a Web Worker. [Arcade](examples/arcade) uses a Worker to keep the simulation separate from rendering.

- For a World file that both languages can open, use [SQLite](docs/storage-migration.md#select-sqlite-explicitly). The special path `:memory:` selects a temporary SQLite database and still requires the SQLite package.
- For persistence and replication across Elixir nodes, use [Mnesia](impl/elixir/odgn_ecs/MNESIA.md).

## Quick start: the store alone

### TypeScript

```ts
import { defineComponent, s } from '@odgn/ecs/component';
import { createWorld } from '@odgn/ecs/world';

const position = defineComponent({
  id: 'position',
  schema: { x: s.int(), y: s.int() }
});

const world = await createWorld([position]);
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

{:ok, world} = OdgnEcs.open()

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

To try this checkout, run `bun run pack` and install the core tarball from `dist/packages/`. In Elixir use `{:odgn_ecs, path: ".../impl/elixir/odgn_ecs"}`. See [the Mix projects](impl/elixir/README.md) for adapter setup.

Each TypeScript package is ESM with declarations, for Bun and for browser bundlers. Only a SQLite browser bundle needs sqlite-wasm's two files beside it ([`impl/ts/ecs`](impl/ts/ecs/README.md#databases)).

## The repository

| Path | What |
| --- | --- |
| [`impl/ts/`](impl/ts) | the TypeScript packages, in a Bun workspace |
| [`impl/elixir/`](impl/elixir) | the three Mix projects, each buildable with Mix alone |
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
bun run check:northtalk    # verify NorthTalk pins, lint and completion (needs network)
bun run check:packages     # pack the TypeScript packages and use them from outside the workspace

cd impl/elixir/odgn_ecs && mix deps.get && mix test   # one Mix project, without Bun
```

[`docs/agents/checks.md`](docs/agents/checks.md) has the details. Commits and changelog fragments follow [`docs/agents/commits.md`](docs/agents/commits.md).

## Licence

MIT, © 2025–2026 Alex Veenendaal. See [LICENSE](LICENSE). This code began in [Hero World](https://github.com/odogono/hero-world), and its history came with it.
