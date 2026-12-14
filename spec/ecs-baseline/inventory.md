# What moves to odgn-ecs, at e809b45

The source the [extraction plan](https://github.com/odogono/odgn-ecs/blob/main/docs/plans/ecs-extraction.md) reviewed, as it stood at `e809b45f4b7d167a379e46f66a76b23951bcc43b`. `origin/main` was still at that commit when the baseline was taken, so nothing in these paths has changed since the review. E1 compares the imported tree against this list.

## The seven libraries and Arcade

Counts are of tracked files (`git ls-files`). History counts are commits on `main` that touch the path.

| Source | Package | Files | Lines | Tests | Commits | First commit |
| --- | --- | --- | --- | --- | --- | --- |
| `packages/ecs` | `odgn-ecs` (npm name, no version) | 109 | 22,071 | 358 in 37 files | 135 | `82f1ea2`, 2025-08-28 |
| `packages/ecs-talk` | `ecs-talk` (private) | 13 | 2,187 | 45 in 2 files | 20 | `c36713d`, 2026-10-31 |
| `packages/ecs-engine` | `ecs-engine` (private) | 12 | 1,303 | 17 in 2 files | 2 | `856e5b9`, 2026-11-06 |
| `packages/odgn_ecs` | `:odgn_ecs` 0.1.0 | 14 | 2,522 | 100 | 14 | `420676d`, 2026-11-02 |
| `packages/odgn_edl` | `:odgn_edl` 0.1.0 | 19 | 2,791 | 72 | 5 | `d380f04`, 2026-11-02 |
| `packages/odgn_ecs_talk` | `:odgn_ecs_talk` 0.1.0 | 11 | 1,901 | 43 | 18 | `b815250`, 2026-11-02 |
| `packages/odgn_ecs_engine` | `:odgn_ecs_engine` 0.1.0 | 14 | 1,616 | 26 | 5 | `aee9315`, 2026-11-05 |
| `packages/arcade` | `arcade` (private) | 18 | 1,464 | 4, and 1 Chromium journey | 5 | `c942f6f`, 2026-11-06 |
| `spec/ecs` | the shared cases | 7 | | 61 cases | 8 | `8e6fa2e`, 2026-11-04 |

**Earlier paths.** `packages/ecs` began as `test-entity/`. `82f1ea2` ("chore: moved ecs into packages") renamed it, and 34 commits touch `test-entity/` before then, from `063dc9f` ("chore: initial checkin", 2025-08-20). `git log --follow` on a file in `packages/ecs` reaches them.

### Public surface

- **`odgn-ecs` subpath exports:** `.`, `./component`, `./db`, `./edl`, `./entity`, `./events`, `./loop`, `./store`, `./system`, `./types`, `./world`.
  - Dependencies: `mitt` ^3.0.1, `odgn-helpers` (workspace), `peggy` ^5.1.1 and `ts-pegjs` ^4.2.3.
  - Peers: `eslint`, `prettier`, `typescript` ^6 and `zod` ^4.
  - `scripts/generate-from-edl.ts` is a generator. `src/edl/parser.ts` is generated from `src/edl/edl.peggy` by `bun run generate:edl`.
- **`ecs-talk` exports `.`:** `createEcsTalk`, `location`, `linearize`, `toValue` and `fromScript`. It depends on `@northtalk/ts` 0.7.0 and `odgn-ecs`.
- **`ecs-engine` exports `.`:** the `engine`, `tables` and `timers` modules. It depends on `@northtalk/ts` 0.7.0, `ecs-talk` and `odgn-ecs`.
- **`arcade`** has no exports.
  - Dependencies: `odgn-ecs`, `@sqlite.org/sqlite-wasm` ^3.54.1-build1 and `three` 0.180.0.
  - Files: `src/sim/` (components, rng, sim), `src/bench.ts`, `src/browser/` (page, Worker and protocol), and `scripts/bundle.ts` and `scripts/serve.ts`.
- **Elixir modules:**
  - `odgn_ecs`: `OdgnEcs`, `.Column`, `.Component`, `.SQL`, `.Error` and `.System`. It depends on `exqlite ~> 0.27`, locked at 0.43.0.
  - `odgn_edl`: `OdgnEdl`, `.Parser`, `.Build`, `.Migrate`, `.Plan`, `.Record`, `.Includes`, `.Include`, `.Atom`, `.Entity`, `.ComponentDef`, `.Column`, `.Ref` and `.Error`. It depends on `nimble_parsec ~> 1.4` and `odgn_ecs` (path).
  - `odgn_ecs_talk`: `OdgnEcsTalk`, `.MessagePath` and `.Values`. It depends on `odgn_ecs`, `odgn_edl` (paths) and `north_talk` (git, `impl/elixir`, ref `5bae9a9`).
  - `odgn_ecs_engine`: `OdgnEcsEngine`, `.Delivery`, `.Step`, `.Tables` and `.Timers`. It depends on the other three (paths), `north_talk` (git, `5bae9a9`) and `telemetry ~> 1.2`.

## Helpers the libraries use

Only `packages/ecs` imports `odgn-helpers`. `ecs-talk`, `ecs-engine` and `arcade` don't.

| Function | From | Used in |
| --- | --- | --- |
| `toSnakeCase` | `odgn-helpers/string` | `db/helpers.ts`, `component/index.ts`, `component/define.ts`, `schema/cdef-to-sql.ts`, `schema/cdef-to-zod.ts`, `schema/cdef-to-types.ts`, `schema/component-hash.ts`, `helpers/convert-keys.ts`, `scripts/generate-from-edl.ts` |
| `toCamelCase` | `odgn-helpers/string` | four of the files above, imported together with `toSnakeCase` |
| `createLog` | `odgn-helpers/log` | `world/index.ts`, `component/defaults.ts` |
| `murmurHash` | `odgn-helpers/hash` | `schema/component-hash.ts` |
| `makeTempFile`, `deleteTempFile` | `odgn-helpers/file` | tests only: `entity/__test__/clone.test.ts`, `copy.test.ts` |

## The six shared case files in `spec/ecs`

`spec/ecs/README.md` describes the format. The table gives the first 16 hex digits of each file's SHA-256.

| File | Cases | SHA-256 (16) | Run by |
| --- | --- | --- | --- |
| `query/basics.json` | 26 | `44bdf026c07749d3` | `odgn_ecs/test/conformance_test.exs`, `ecs/src/store/__test__/conformance.test.ts` |
| `changes/basics.json` | 12 | `69129c608cfea89d` | the same two |
| `changes/put-many.json` | 5 | `b2474938df4e0c4e` | the same two |
| `systems/basics.json` | 8 | `9fa7db145083053b` | the same two |
| `steps/basics.json` | 7 | `d23b3183aae78b2d` | `odgn_ecs_engine/test/steps_test.exs`, `ecs-engine/src/__test__/steps.test.ts` |
| `steps/order.json` | 3 | `58db41c63499604f` | the same two |

## What stays in Hero World and depends on them

- **TypeScript:** `mua-world` (`odgn-ecs`, `ecs-talk`, `ecs-engine`, imported from 28 source files) and `mua-local` (`odgn-ecs`, imported from 10). `mua_client` bundles `mua-local`'s Worker (`mua-local/bundle`).
- **Elixir:** `mua_world` (all four libraries, by path) and `mua_server` (`odgn_ecs`, `odgn_edl` and `odgn_ecs_talk`, by path).
- **Build and CI files that name these paths:**
  - Build: `Dockerfile` (four `COPY packages/odgn_*` steps), root `package.json` (`--filter` lists) and `tsconfig.json`.
  - Tooling: `tools/typecheck/check.ts` and `tools/northtalk/pins.ts`.
  - CI: `.github/workflows/ci.yml` (cache keys hash every `mix.lock`), and `.woodpecker/check.yaml`, `elixir.yaml` and `e2e.yaml`.
- **The Base Verbs include check:** `packages/ecs/src/edl/__test__/includes.test.ts` reads `spec/mua/commands/house.edl` and the `mua-scripts` named root. H2 moves it to Mua's tests.
