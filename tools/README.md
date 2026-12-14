# Tools

Checks and scripts for the whole repository. Each runs from the root.

| Tool                                                                                                                         | Run by                                             |
| ---------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------- |
| [`typecheck/check.ts`](typecheck/check.ts): `tsc` on each TypeScript project                                                 | `bun run typecheck`                                |
| [`elixir/check.sh`](elixir/check.sh), [`elixir/deps.sh`](elixir/deps.sh): each Mix project's deps, format, compile and tests | `bun run check:elixir`, `bun run setup`            |
| [`northtalk/pins.ts`](northtalk/pins.ts): the NorthTalk versions agree                                                       | `bun run check:northtalk`                          |
| [`commits/`](commits): commit subjects, changelog fragments and ADR numbers                                                  | the git hooks in `.githooks/`, `bun run changelog` |

Release scripts arrive with [#7](https://github.com/odogono/odgn-ecs/issues/7).
