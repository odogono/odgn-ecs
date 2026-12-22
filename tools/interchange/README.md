# World file interchange

Passes World files between the TypeScript libraries and the Elixir ones, in both directions, and checks each file against the pre-extraction baseline ([`spec/ecs-baseline`](../../spec/ecs-baseline)) and the expectations in [`corpus/interchange`](../../corpus/interchange). The rules it checks are in [the storage chapter](../../spec/storage.md).

```sh
bun run check:interchange      # from the repository root
```

It needs:

- **Mix,** with `mix deps.get` already run in `impl/elixir/odgn_ecs_talk` (`bun run setup` does this);
- **Playwright's Chromium:** `bunx playwright install chromium` in this directory.

## Runtimes

| Runtime   | Libraries                     | SQLite                                    | Stage runner                                                   |
| --------- | ----------------------------- | ----------------------------------------- | -------------------------------------------------------------- |
| `bun`     | `@odgn/ecs`, `@odgn/ecs-talk` | `bun:sqlite`, a file on disk              | [`bun.ts`](bun.ts)                                             |
| `browser` | the same, bundled             | sqlite-wasm in a Chromium Worker, in OPFS | [`worker.ts`](worker.ts), driven by [`browser.ts`](browser.ts) |
| `elixir`  | `odgn_ecs`, `odgn_ecs_talk`   | exqlite, a file on disk                   | [`elixir.exs`](elixir.exs)                                     |

The browser takes a file in as bytes, as loading a save does (`replaceDatabase`), and gives it back as the bytes of the closed file in OPFS. Bun and Elixir open the closed file in place.

## The stages

[`stages.ts`](stages.ts) and [`elixir.exs`](elixir.exs) run the same four stages, step for step, on the baseline's inputs: `components.json`, `main.edl` with `rooms.edl`, `main-v2.edl` and `bell.talk`.

1. **`write`**: the baseline scenario on a new World. It builds `main.edl`, makes edits during play, runs the `decay` System at 2500, sets a durable timer due at 6500 with arguments `[5, "loud"]`, and closes with a Request still waiting. It also creates a table of the Host's own, `host_outbox`, which records what Scripts `show`.
2. **`migrate`**: reopens the World and migrates it to `main-v2.edl`.
3. **`play`**, in the other language:
   - reopens the World;
   - reports the change set it starts with (empty), the input left waiting (reported abandoned) and the stored World time;
   - writes `stats` without `speed`, so the default fills it;
   - gives the new `garden` a Reference to the key, and writes `±9,007,199,254,740,991` in an `int` property (`bounds`) and nested in `json` (`meta.props`);
   - creates an entity with omitted optional properties (`described.note` and `meta.props`), which must read back as null;
   - deletes the guard, which deletes the shadow tethered to it;
   - runs the engine on to 6500, where the timer fires with its arguments and the System runs, then commits a keyed Step at 5,000,000,000 ms (beyond 2^32 ms).
4. **`read`**, back in the first language: reopens the World, reads every entity and Definition name back through its own API, and runs the engine on to 5,000,001,000 ms, when the System runs again.

## The paths

1. **Each runtime's `write`** must match the pre-extraction World of the same runtime (`<runtime>-played.db`) row for row, and report what that run did. The one exception: TypeScript now stores `tether.to` required, as `components.json` says. The pre-extraction builder couldn't declare a required Reference.
2. **Each candidate, each way:** bun → elixir → bun, elixir → bun → elixir, browser → elixir → browser and elixir → browser → elixir.
3. **The pre-extraction Worlds:** `bun-played.db` and `browser-played.db` → elixir → TypeScript, and `elixir-played.db` → bun or browser → elixir. A World the pre-extraction TypeScript wrote stores every Reference optional. Both libraries refuse to make a stored column required, so these runs declare References optional (`ODGN_INTERCHANGE_OPTIONAL_REFERENCES=1`), as that World was written.

On every path:

- **The Host's row:** before `migrate`, the check writes a row of the Host's own into `host_outbox`, creating the table in a pre-extraction World. It must be there, unchanged, straight after `migrate`.
- **`migrate`** must leave the file as the pre-extraction `migrate` of the same World did, row for row, whichever language migrates it. Its plan must be the plan the migrating language made before the extraction.
- **`play`** must report what [`play.json`](../../corpus/interchange/play.json) says.
- **`read`** must report what [`read.json`](../../corpus/interchange/read.json) says.
- **The file** must then hold what [`world.json`](../../corpus/interchange/world.json) says: every schema object by name and every row.

The comparisons allow only these differences:

- **`ecs_meta`:** TypeScript creates an empty `ecs_meta` table, which Elixir doesn't use. An empty one is left out of every comparison.
- **SQL text:** the two languages spell some `CREATE` statements differently. Objects are compared by type and name, and rows by value.
- **File bytes:** two files that hold the same rows may differ byte for byte. Only the rows are compared.

[`spec/discrepancies.md`](../../spec/discrepancies.md) lists the differences between the languages.

## When it fails

A failed check writes the actual and expected values beside each other in the run's temporary directory and names them. The directory is kept, with every World file the run made.

`bun tools/interchange/run.ts --update` rewrites `corpus/interchange` from the first round trip. Do this only when a rule changes on purpose, and review the diff as you would any change to the corpus.
