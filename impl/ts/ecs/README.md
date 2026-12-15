# @odgn/ecs

An entity-component store on SQLite, for Bun and the browser, with EDL to describe a World, Build it and Migrate it when the text changes. A World written here opens in the Elixir implementation, [`odgn_ecs`](https://github.com/odogono/odgn-ecs/tree/main/impl/elixir/odgn_ecs), and the reverse. It includes [the engine](https://github.com/odogono/odgn-ecs/blob/main/impl/ts/ecs/docs/engine.md). Only Worlds running NorthTalk Scripts need [`@odgn/ecs-talk`](https://github.com/odogono/odgn-ecs/tree/main/impl/ts/ecs-talk).

```ts
import { defineComponent, s } from '@odgn/ecs/component';
import { createWorld } from '@odgn/ecs/world';

const position = defineComponent({
  id: 'position',
  schema: { x: s.int(), y: s.int() }
});

const world = await createWorld([position], { path: 'world.db' });
world.create({ position: { x: 1, y: 2 } });
world.flush();

world.queryAll({ where: [['position', 'x', '<', 3]], with: ['position'] });
```

## Databases

- **Bun:** `bun:sqlite`, the default. It is loaded only when a World asks for it, so a browser bundle never needs it.
- **Browsers:** sqlite-wasm, with `createWorld(defs, { type: DatabaseType.WASM })` from `@odgn/ecs/db`. It runs in memory, or in the Origin Private File System from a Worker with `opfs: true`.

  `@sqlite.org/sqlite-wasm` loads `sqlite3.wasm` and `sqlite3-opfs-async-proxy.js` by URL, from beside the bundle that imports it. Copy them from `node_modules/@sqlite.org/sqlite-wasm/dist/` into your output.

  OPFS needs a cross-origin isolated page, with the COOP and COEP headers.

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
| `@odgn/ecs/db`        | the databases                                  |
| `@odgn/ecs/events`    | Events (TypeScript only)                       |
| `@odgn/ecs/loop`      | the Frame loop (TypeScript only)               |
| `@odgn/ecs/types`     | types                                          |

The API, and how changes and `flush` behave, are in [docs/api.md](https://github.com/odogono/odgn-ecs/blob/main/impl/ts/ecs/docs/api.md). EDL is in [docs/EDL.md](https://github.com/odogono/odgn-ecs/blob/main/impl/ts/ecs/docs/EDL.md).

MIT licensed.
