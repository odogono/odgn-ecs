# Tools

Checks and scripts for the whole repository. Each runs from the root.

| Tool                                                                                                                                                          | Run by                                             |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------- |
| [`typecheck/check.ts`](typecheck/check.ts): `tsc` on each TypeScript project                                                                                  | `bun run typecheck`                                |
| [`elixir/check.sh`](elixir/check.sh), [`elixir/deps.sh`](elixir/deps.sh): each Mix project's deps, format, compile and tests                                  | `bun run check:elixir`, `bun run setup`            |
| [`elixir/rehearse.sh`](elixir/rehearse.sh): installs the Elixir release from a throwaway Hex and Git mirror in clean projects                                 | `sh tools/elixir/rehearse.sh`                      |
| [`northtalk/pins.ts`](northtalk/pins.ts): the NorthTalk versions agree                                                                                        | `bun run check:northtalk`                          |
| [`pack/pack.ts`](pack/pack.ts), [`pack/verify.ts`](pack/verify.ts): build and pack the TypeScript packages, then install and check them outside the workspace | `bun run pack`, `bun run check:packages`           |
| [`interchange/`](interchange): World files passed between TypeScript, on Bun and in a browser, and Elixir, checked against the baseline                       | `bun run check:interchange`                        |
| [`commits/`](commits): commit subjects, changelog fragments and ADR numbers                                                                                   | the git hooks in `.githooks/`, `bun run changelog` |

Release scripts arrive with [#7](https://github.com/odogono/odgn-ecs/issues/7).
