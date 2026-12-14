# ECS extraction baseline

This records what Hero World's ECS libraries did before they moved to [`odogono/odgn-ecs`](https://github.com/odogono/odgn-ecs). It covers [#338](https://github.com/odogono/hero-world/issues/338), step 1 of the [extraction plan](https://github.com/odogono/odgn-ecs/blob/main/docs/plans/ecs-extraction.md).

- **Checks:** what passed, and what was already failing or noisy.
- **Synthetic Worlds:** made by both implementations and by a browser, for the interchange work (odgn-ecs#5) and Hero World's candidate checks (#340, #341).
- **Arcade benchmark:** its parameters and results (odgn-ecs#6).

What moves, and what still depends on it, is in [inventory.md](inventory.md).

## Source and toolchain

- **Revision:** `e809b45f4b7d167a379e46f66a76b23951bcc43b` (2026-11-16). This is the commit the plan reviewed, and `origin/main` on 2026-12-14. Nothing in the selected paths has changed since the review.
- **Machine:** Apple M5, 10 cores, 24 GB, macOS 27.2.1 (arm64).
- **Toolchain:**

  | Tool | Version | Notes |
  | --- | --- | --- |
  | Bun | 1.4.5 | `bun:sqlite` is SQLite 3.54.0 |
  | Elixir | 1.20.5 | |
  | Erlang/OTP | 29 | CI and the Dockerfile use OTP 28 |
  | exqlite | 0.43.0 | SQLite 3.54.1 |
  | Node | 26.15.0 | only for `npx` |
  | `@northtalk/ts` | 0.7.0 | |
  | `north_talk` | `5bae9a9938925d7609476726b4cc8b5acd33277e` | `bun run check:northtalk` agrees |
  | `@sqlite.org/sqlite-wasm` | 3.54.1-build1 | |
  | Playwright | 1.64.1 | Chrome Headless Shell 156.0.8078.4 (chromium-headless-shell v1248) |
  | Docker Desktop | 29.8.0 | aarch64 |

- **Lockfiles**, by the first 16 hex digits of their SHA-256:

  | Lockfile | SHA-256 (16) |
  | --- | --- |
  | `bun.lock` | `00dcb61130dfafb6` |
  | `mua_server/mix.lock` | `d5b335356d302b24` |
  | `mua_world/mix.lock` | `09c6ae79376c4d3c` |
  | `odgn_ecs_engine/mix.lock` | `09c6ae79376c4d3c` |
  | `odgn_ecs_talk/mix.lock` | `09c6ae79376c4d3c` |
  | `odgn_ecs/mix.lock` | `1782c07b6b0c1818` |
  | `odgn_edl/mix.lock` | `fb3eff23b23b1118` |

## Checks

Everything ran from a clean worktree of the revision above, after `bun run setup`, which exited 0.

| Check | Result | Time |
| --- | --- | --- |
| `bun run check`: lint, format, typecheck, Bun tests, then `check:elixir` | exit 0 | 129 s |
| `bun run check:northtalk` | exit 0: `@northtalk/ts` 0.7.0 and 4 `mix.exs` files at `5bae9a9` | |
| `mua_client`: `bun run e2e` (Playwright, Phoenix on 4100/4101) | 15 passed | 24 s |
| `mua-local`: `bun run e2e` (Worker and preview) | 5 passed | 9 s |
| `arcade`: `bun run e2e` | 1 passed | 2 s |
| `docker build --no-cache .` | exit 0, image `sha256:4ec33ca05689…`, 425 MB, arm64 | 35 s |

Test counts from `bun run check`. Nothing failed or was skipped, and no test has a `skip` or `todo` tag.

| Bun tests | Pass | Files | | Mix tests | Pass |
| --- | --- | --- | --- | --- | --- |
| `tools` | 16 | 4 | | `mua_server` | 83 |
| `odgn-helpers` | 200 | 5 | | `mua_world` | 377 |
| `odgn-ecs` | 358 | 37 | | `odgn_ecs` | 100 |
| `ecs-talk` | 45 | 2 | | `odgn_ecs_engine` | 26 |
| `ecs-engine` | 17 | 2 | | `odgn_ecs_talk` | 43 |
| `arcade` | 4 | 1 | | `odgn_edl` | 72 |
| `mua-world` | 145 | 11 | | | |
| `mua-local` | 78 | 8 | | | |
| `mua-client` | 99 | 9 | | | |
| **Total** | **962** | | | **Total** | **701** |

### Existing failures and noise

These were present before the extraction. They are not regressions.

- **The Chromium journeys need Playwright's browser.** Without it, all 21 fail at once with `browserType.launch: Executable doesn't exist`. On this machine, run `bunx playwright install chromium` from `packages/mua_client` first. CI installs it in its own image or step.
- **A deprecation warning:** `"xref: [exclude: ...]" in your mix.exs file is deprecated` appears while `mua_server` compiles. It comes from a dependency's `mix.exs`, not from this repository's.
- **An unused default in a test:** `odgn_edl/test/migrate_test.exs:77` warns `default values for the optional arguments in the private function open/1 are never used`. Test files aren't compiled with `--warnings-as-errors`.
- **Expected log lines:**
  - `mua_world`'s tests log `[error] World … can't start` and `[warning] … failed` for the failures they test.
  - `mua-client`'s `mirror-keeper.test.ts` prints `The mirror couldn't apply a Step: null is not an object`.
- **Cached Docker layers:** an earlier build reused cached Debian layers and gave a 381 MB image in 36 s. The `--no-cache` build above is the reference.

## Synthetic Worlds

`worlds/` holds small SQLite Worlds, each with the logical dump it must match. They are made from synthetic inputs only. There is no player data: the one player-shaped account, "Ada", is invented by the generator.

| File | Written by | What it is |
| --- | --- | --- |
| `bun-played.db` | `odgn-ecs`, `ecs-talk`, `ecs-engine` on `bun:sqlite` | The scenario below, closed |
| `bun-migrated.db` | the same | A copy, reopened and migrated to `main-v2.edl` |
| `elixir-played.db` | `odgn_ecs`, `odgn_edl`, `odgn_ecs_talk`, `odgn_ecs_engine` | The same scenario, closed |
| `elixir-migrated.db` | the same | The same migration |
| `browser-played.db` | the TypeScript libraries in a Chromium Worker, on sqlite-wasm in OPFS | The scenario, read back from OPFS |
| `browser-migrated.db` | the same | The same migration |
| `mua-local-save.db` | mua-local's own Worker in Chromium | A Local World save (ADR 0023): join as Ada, `open crate`, `north`, place a satchel, then **Save** |

Each `.db` has a `.json` beside it, written by [`tools/dump.ts`](tools/dump.ts). It holds every schema object and every row, in a stable order. `*-log.json` records what the file alone doesn't show: each Definition name's id, Pat's Entity ID (`pat`), each Step's change set and World time, and the Migration plan. `mua-local-log.json` is the transcript of the save's session.

**The dump is independent of the libraries.** `dump.ts` reads a file with `bun:sqlite` alone and imports no ECS code. A candidate can therefore be checked against these files without trusting its own reader. Regenerate them only to re-verify this baseline at this revision, never with the extracted code.

### The scenario

The inputs are in `inputs/`: `components.json`, `main.edl` (which includes `rooms.edl`), `main-v2.edl` and `bell.talk`. [`generate/scenario.ts`](generate/scenario.ts) runs the scenario in TypeScript, and [`generate/elixir.exs`](generate/elixir.exs) runs it in Elixir, step for step.

1. **Define the components.** These are the adapter's `location` and `components.json`'s seven:
   - a `json` column, `meta.props`
   - a required string and an optional string, `described`
   - `stats`: an indexed `int` with a default, a `float` and an `array`
   - `exits`: `json`
   - `door`: a Play-state `boolean`
   - `holder`: a Play-state Reference that nullifies
   - `tether`: a required Reference that cascades
2. **Build `main.edl`.** It brings in an include, atom inheritance, and `$name` References in `location`, `exits`, `holder` and `tether`.
3. **Make edits during play, outside a Step.** Open the gate, and set the guard's hp to 17. Create Pat's Entity in the hall, holding the sign. It is a bare Entity, not a Player: there is no Account or Character. Then delete the sign. This nullifies Pat's `holder.item` and records `sign` in `edl_deleted_name`.
4. **Start the engine.** Arm the `decay` System at 0. It runs every 1000 and takes 1 hp from each entity with `stats`. Start the timer Capability and load `bell.talk` as the `bell` atom's Script.
5. **Step at 1500:** send `arm 5, "loud"` to the tower. This stores a durable timer, `bell`, due at 6500 ms, with args `[5, "loud"]`.
6. **`advance(2500)`:** `decay` runs once, the key goes to hp 2 and the guard to hp 16, and its `last_run` is 2500.
7. **Step at 3000:** ask the tower `slow`, a Request whose Run waits 2 s. Close the World with it still waiting, which leaves an `ecs_engine_waiting` row.
8. **Migrate a copy** to `main-v2.edl`:
   - The tower's name changes, the gate moves to the yard with a new base `heavy`, and `garden` is added.
   - The Migration keeps what play changed: the gate's `door`, and the key's and guard's `stats`.
   - It reports `sign` missing and `old_bench` gone (not pruned).

Entity ids are the same in every implementation:

| Entity | Id |
| --- | --- |
| hall | 1 |
| yard | 2 |
| tower | 3 |
| gate | 4 |
| key | 5 |
| guard | 6 |
| shadow | 7 |
| sign (deleted) | 8 |
| old_bench | 9 |
| Pat's Entity | 10 |
| garden (after the Migration) | 11 |

### How the implementations already differ

These are the differences between the TypeScript and Elixir dumps of the same scenario. The browser and Bun Worlds are identical: same dumps, same logs. odgn-ecs#5 needs these differences on record.

1. **TypeScript creates an `ecs_meta` table, and Elixir doesn't.** It is TypeScript-only (`ecs/src/world/index.ts`) and empty here.
2. **The `edl_definition_deleted` trigger is spelled differently.** Elixir quotes `"c_edl_definition"` and TypeScript doesn't. The behaviour is the same.
3. **A required Reference is stored as optional by TypeScript.** `s.entityId()` is always `.optional()` (`ecs/src/component/builder.ts`), so TypeScript can't declare one required. `tether.to` is `"optional":false` in Elixir's `ecs_components` and `true` in TypeScript's. The tables are identical.
4. **Elixir's Migration plan has a `lineage: null` key** for an entity whose bases didn't change. TypeScript leaves the key out.

### The Local World save

`mua-local-save.db` holds mua's application tables, beside the ECS ones:

- `mua_local`: the save's account and character
- `mua_outbox`, `mua_notices`, `mua_identities` and `mua_npc_queue`
- TypeScript's `ecs_meta`

Its Worker has no injectable clock, so `ecs_engine_meta.world_time` is wall-clock milliseconds since the World started. It was 206 and 204 in two runs. Its dump masks that one column (`--mask ecs_engine_meta.value`). Everything else is identical from run to run, including the lifecycle timers armed at World time 0.

## Arcade benchmark

`cd packages/arcade && bun run bench`. The parameters are in `src/bench.ts`:

- seed 42, `godMode`, `steadyAsteroids: K`
- the scripted input `{fire: true, thrust: i % 120 < 20, turn: sin(i / 50)}`
- 60 warm-up and 300 measured Frames at 60 per second
- an 8 ms Frame budget
- three variants: `memory`, `memory-no-triggers` and `file`

Median and p99 Frame times in ms, with Bun 1.4.5 on the machine above:

| K | entities | memory median | memory p99 | no-triggers median | no-triggers p99 | file median | file p99 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 100 | 109 | 0.33 | 0.94 | 0.26 | 0.78 | 0.36 | 1.27 |
| 250 | 258 | 0.62 | 1.37 | 0.51 | 1.17 | 0.70 | 3.14 |
| 500 | 508 | 1.15 | 1.85 | 0.95 | 1.60 | 1.24 | 3.53 |
| 1000 | 1008 | 2.33 | 3.02 | 2.09 | 3.34 | 2.43 | 4.55 |
| 2000 | 2007 | 4.38 | 5.54 | 3.71 | 4.41 | 4.54 | 6.63 |
| 5000 | 5007 | 10.84 ✗ | 14.63 | 9.62 ✗ | 11.12 | 13.35 ✗ | 19.61 |

The full output, with flush and per-System medians, is in [`arcade-bench.txt`](arcade-bench.txt). Timings vary between runs and machines, so compare them on one machine.

**Behaviour has a fingerprint.** [`worlds/arcade.json`](worlds/arcade.json) is written by [`generate/arcade.ts`](generate/arcade.ts). It is the same scenario for K = 100, 500 and 1000 over 360 Frames: a SHA-256 of the snapshot every 60 Frames, and the final entity counts, lives, score and wave. A moved Arcade must reproduce it exactly before its timings are worth comparing.

## Reproducing it from another checkout

```sh
git fetch origin && git worktree add <dir> <this branch or commit>
cd <dir> && bun run setup
(cd packages/mua_client && bunx playwright install chromium)

bun run check                     # and keep its exit status
bun run check:northtalk
for p in mua_client mua-local arcade; do (cd packages/$p && bun run e2e); done
docker build --no-cache .
(cd packages/arcade && bun run bench)

sh spec/ecs-baseline/verify.sh    # the Worlds: see below
```

[`verify.sh`](verify.sh) runs two checks:

- It confirms that every expected World is present, with both its `.db` and its `.json`, and that the `.db` still dumps to the `.json`. It also requires every log and `arcade.json`.
- It regenerates everything with [`generate.sh`](generate.sh) into a temporary directory. Then it checks each regenerated World against the committed dump, and compares each log and the Arcade fingerprint with `worlds/`.

A missing file fails either check, so an incomplete copy can't pass. `verify.sh --files` runs only the first check, which needs nothing but Bun. Use it to check a copy of the fixtures, such as one imported into odgn-ecs.

To use a World elsewhere, copy the `.db` and its `.json`. Then check the result of your own reopening or migration with:

```sh
bun spec/ecs-baseline/tools/dump.ts <world.db>                     # print a dump
bun spec/ecs-baseline/tools/dump.ts --check <world.db> <dump.json> # compare

# the Local World save: its World time follows the wall clock
bun spec/ecs-baseline/tools/dump.ts --mask ecs_engine_meta.value \
  --check mua-local-save.db mua-local-save.json
```

Close every connection to a World before you dump it. `dump.ts` refuses a World whose `-wal` or `-journal` still holds changes, since the main file alone would then be out of date.

### Generating one part

| Part | Command, from the repository root |
| --- | --- |
| Bun | `bun spec/ecs-baseline/generate/bun.ts <dir>` |
| Elixir | `cd packages/odgn_ecs_engine && mix run ../../spec/ecs-baseline/generate/elixir.exs <dir>` |
| Browser | `bun spec/ecs-baseline/generate/browser.ts <dir>` (Chromium via mua-local's Playwright) |
| Arcade | `bun spec/ecs-baseline/generate/arcade.ts <file>` |

The generators import the libraries by relative path from `packages/`, so they always run the code at this revision. The workspace packages aren't linked at the repository root.
