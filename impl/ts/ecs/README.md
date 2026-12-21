# @odgn/ecs

An entity-component store with private memory and optional SQLite, for Bun, Node.js and the browser, with EDL to describe a World, Build it and Migrate it when the text changes. A World written here opens in the Elixir implementation, [`odgn_ecs`](https://github.com/odogono/odgn-ecs/tree/main/impl/elixir/odgn_ecs), and the reverse. It includes [the engine](https://github.com/odogono/odgn-ecs/blob/main/impl/ts/ecs/docs/engine.md). Only Worlds running NorthTalk Scripts need [`@odgn/ecs-talk`](https://github.com/odogono/odgn-ecs/tree/main/impl/ts/ecs-talk).

```ts
import { defineComponent, s } from '@odgn/ecs/component';
import { createWorld } from '@odgn/ecs/world';

const position = defineComponent({
  id: 'position',
  schema: { x: s.int(), y: s.int() }
});

const world = await createWorld([position]);
world.create({ position: { x: 1, y: 2 } });
world.flush();

world.queryAll({ where: [['position', 'x', '<', 3]], with: ['position'] });
```

## Databases

`createWorld([position])` opens a fresh World in pure JavaScript memory. You can also select it explicitly with `createWorld([position], { backend: 'memory' })`. The memory backend runs on the browser’s main thread or in a Worker without SQLite or WASM. `world.flush()` applies pending changes in memory. `await world.close()` discards the World.

For files or a temporary SQLite database (`path: ':memory:'`), install `@odgn/ecs-sqlite`, call its `registerSqliteBackend()` and pass a path and driver to `createWorld`. See the [storage migration guide](https://github.com/odogono/odgn-ecs/blob/main/docs/storage-migration.md) for browser Worker setup and the backup required before upgrading a file to format 2.

## Exports

| Subpath               | What it gives                                  |
| --------------------- | ---------------------------------------------- |
| `@odgn/ecs`           | all of the below                               |
| `@odgn/ecs/component` | `defineComponent` and `s`, the schema builders |
| `@odgn/ecs/world`     | the World                                      |
| `@odgn/ecs/entity`    | queries                                        |
| `@odgn/ecs/store`     | the store beneath the World, including Systems |
| `@odgn/ecs/system`    | Systems                                        |
| `@odgn/ecs/edl`       | EDL: parse, Build and Migrate                  |
| `@odgn/ecs/engine`    | Steps, Deliveries, World time and timers       |
| `@odgn/ecs/events`    | Events (TypeScript only)                       |
| `@odgn/ecs/loop`      | the Frame loop (TypeScript only)               |
| `@odgn/ecs/types`     | types                                          |

The API, and how changes and `flush` behave, are in [docs/api.md](https://github.com/odogono/odgn-ecs/blob/main/impl/ts/ecs/docs/api.md). EDL is in [docs/EDL.md](https://github.com/odogono/odgn-ecs/blob/main/impl/ts/ecs/docs/EDL.md).

MIT licensed.
