# Implementations

Each language implements the same store, EDL, NorthTalk adapter and engine, held to the rules in [`spec/`](../spec) and the cases in [`corpus/`](../corpus) ([ADR 0001](../docs/adr/0001-shared-behaviour-changes-every-implementation-in-one-pr.md)). The package boundaries are the same in each language.

| Directory | Language | Builds with |
| --- | --- | --- |
| [`ts/`](ts) | TypeScript: `ecs` (store and EDL), `ecs-talk`, `ecs-engine`, and `helpers` until [#3](https://github.com/odogono/odgn-ecs/issues/3) folds it into `ecs` | the Bun workspace at the root |
| [`elixir/`](elixir) | Elixir: `odgn_ecs`, `odgn_edl`, `odgn_ecs_talk`, `odgn_ecs_engine` | Mix, in each project, without Bun |
| `go/` | Go | reserved, not started |

## Go, later

Go is future work, outside the first release. It would start under `impl/go/` with the store: queries, transactions and Systems, a corpus runner, and exchanging SQLite files with both existing implementations. EDL, the adapter and the engine would be later milestones. Each capability joins the same-PR rule once it passes the corpus.
