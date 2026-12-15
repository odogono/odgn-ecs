# Checks

In a fresh clone or worktree, run `bun run setup` first. It runs `bun install`, then `mix deps.get` in every Mix project ([`tools/elixir/deps.sh`](../../tools/elixir/deps.sh)).

| Command | What it runs |
| --- | --- |
| `bun run check` | `check:ts`, then `check:elixir` |
| `bun run check:ts` | ESLint and Prettier on `@odgn/ecs`, `@odgn/ecs-talk` and `arcade`; Prettier on `tools/`; `tsc` on each of those and on `tools/` ([`tools/typecheck/check.ts`](../../tools/typecheck/check.ts)); and the tests of all of them. `tools/` isn't linted |
| `bun run check:elixir` | in each Mix project: `deps.get`, `format --check-formatted`, `compile --warnings-as-errors` and `test` ([`tools/elixir/check.sh`](../../tools/elixir/check.sh)). Without `mix` it fails rather than check nothing; set `CHECK_ELIXIR_SKIP=1` to skip it on purpose |
| `bun run check:packages` | packs the two TypeScript packages as npm would publish them ([`tools/pack/pack.ts`](../../tools/pack/pack.ts)), then installs the tarballs in projects outside the workspace and uses them as a consumer would ([`tools/pack/verify.ts`](../../tools/pack/verify.ts)): every export in Bun, the declarations with `skipLibCheck` off, one store, a Chromium Worker on sqlite-wasm, and the store alone without NorthTalk. It needs the npm registry and Playwright's Chromium (`cd examples/arcade && bunx playwright install chromium`), so it isn't part of `check` |
| `bun run check:interchange` | passes World files between the TypeScript libraries, on Bun and in a Chromium Worker on sqlite-wasm, and the Elixir ones, both ways, and checks each file against the pre-extraction Worlds and [`corpus/interchange`](../../corpus/interchange) ([`tools/interchange`](../../tools/interchange/README.md)). It needs Mix and Playwright's Chromium (`cd tools/interchange && bunx playwright install chromium`), so it isn't part of `check` |
| `bun run release:check`, `bun run release:rehearse` | that the four libraries name one version, and the whole release rehearsed without publishing ([`docs/release.md`](../release.md)). The rehearsal needs everything the other checks need, plus npm and the network |
| `bun run bench` | Arcade's benchmark ([`bench/`](../../bench/README.md)): it first checks Arcade still plays the pre-extraction baseline's game, then times it. Timings vary with the machine and its load, so it isn't part of `check` |
| `sh tools/elixir/rehearse.sh` | installs the Elixir release before it is public: `odgn_ecs` as a Hex package from a throwaway local Hex and `odgn_ecs_talk` from a local tag in a throwaway mirror, each in a clean Mix project outside the workspace ([`impl/elixir/README.md`](../../impl/elixir/README.md#rehearsing-a-release)). Needs Mix, Git, OpenSSL and the network, not Bun |
| `bun run check:northtalk` | that the TypeScript adapter pins an exact `@northtalk/ts` release published from the commit the Elixir adapter pins. It asks the npm registry, so it isn't part of `check`, and it fails when it finds no pins on either side |

`bun run check` takes a minute or two, and the `pre-push` hook runs it again. Run it once and keep its exit status: `set -o pipefail; bun run check 2>&1 | tail -20`.

## Each language alone

- **Bun:** `check:ts` needs no Elixir. On a machine without Elixir, run `CHECK_ELIXIR_SKIP=1 bun run check`, and push with `CHECK_ELIXIR_SKIP=1 git push`, since the `pre-push` hook runs `bun run check` too.
- **Mix:** each project in `impl/elixir/` builds and tests with only Elixir and Mix: `cd impl/elixir/odgn_ecs && mix deps.get && mix test`.

The `north_talk` git dependency sometimes fails on its first fetch in a fresh clone. `deps.sh` retries once.

## The shared cases

The store, EDL and engine runners in both languages load the cases in `corpus/` by relative path, and fail when a suite is missing, has no files, or has a file with no cases:

| Runner | Cases |
| --- | --- |
| `impl/ts/ecs/src/store/__test__/conformance.test.ts` | the store cases |
| `impl/elixir/odgn_ecs/test/conformance_test.exs` | the store cases |
| `impl/ts/ecs/src/store/__test__/format.test.ts` | `format/` |
| `impl/elixir/odgn_ecs/test/format_test.exs` | `format/` |
| `impl/ts/ecs/src/store/__test__/transfer.test.ts` | `transfer/` (memory) |
| `impl/ts/ecs-sqlite/src/__test__/transfer.test.ts` | `transfer/` (SQLite) |
| `impl/elixir/odgn_ecs/test/transfer_test.exs` | `transfer/` (memory) |
| `impl/elixir/odgn_ecs_sqlite/test/transfer_test.exs` | `transfer/` (SQLite) |
| `impl/ts/ecs/src/edl/__test__/corpus.test.ts` | `edl/` |
| `impl/elixir/odgn_ecs/test/corpus_test.exs` | `edl/` |
| `impl/ts/ecs/src/engine/__test__/steps.test.ts` | `steps/` with `scripts: null` |
| `impl/elixir/odgn_ecs/test/steps_test.exs` | `steps/` with `scripts: null` |
| `impl/ts/ecs-talk/src/__test__/steps.test.ts` | `steps/` |
| `impl/elixir/odgn_ecs_talk/test/steps_test.exs` | `steps/` |

A case added there runs everywhere. `corpus/interchange` is checked by `bun run check:interchange` instead, as it runs every language on the same files.

## In CI

Woodpecker runs these on every PR and push to `main`: conventions, `check` with `check:northtalk`, each Mix project, and the browser checks (Arcade, interchange, packages). See [`tools/ci/README.md`](../../tools/ci/README.md). GitHub Actions runs only the release check and publication ([`docs/release.md`](../release.md)).
