# Checks

In a fresh clone or worktree, run `bun run setup` first. It runs `bun install`, then `mix deps.get` in every Mix project ([`tools/elixir/deps.sh`](../../tools/elixir/deps.sh)).

| Command | What it runs |
| --- | --- |
| `bun run check` | `check:ts`, then `check:elixir` |
| `bun run check:ts` | ESLint, Prettier, `tsc` on each project ([`tools/typecheck/check.ts`](../../tools/typecheck/check.ts)), and the tests of `tools/` and every TypeScript package and example |
| `bun run check:elixir` | in each Mix project: `deps.get`, `format --check-formatted`, `compile --warnings-as-errors` and `test` ([`tools/elixir/check.sh`](../../tools/elixir/check.sh)). It skips with a note when `mix` isn't installed, or when `CHECK_ELIXIR_SKIP` is set |
| `bun run check:northtalk` | that `ecs-talk`'s `@northtalk/ts` was published from the commit each `mix.exs` pins. It asks the npm registry, so it isn't part of `check`, and it fails when it finds no pins |

`bun run check` takes a minute or two, and the `pre-push` hook runs it again. Run it once and keep its exit status: `set -o pipefail; bun run check 2>&1 | tail -20`.

## Each language alone

- **Bun:** `check:ts` needs no Elixir.
- **Mix:** each project in `impl/elixir/` builds and tests with only Elixir and Mix: `cd impl/elixir/odgn_ecs && mix deps.get && mix test`.

The `north_talk` git dependency sometimes fails on its first fetch in a fresh clone. `deps.sh` retries once.

## The shared cases

The store and engine runners in both languages load the cases in `spec/ecs/` by relative path:

| Runner | Cases |
| --- | --- |
| `impl/ts/ecs/src/store/__test__/conformance.test.ts` | the store cases |
| `impl/elixir/odgn_ecs/test/conformance_test.exs` | the store cases |
| `impl/ts/ecs-engine/src/__test__/steps.test.ts` | `steps/` |
| `impl/elixir/odgn_ecs_engine/test/steps_test.exs` | `steps/` |

A case added there runs everywhere.
