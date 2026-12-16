# ODGN ECS — Agent Guidelines

An entity-component store on SQLite in TypeScript and Elixir, with EDL, a NorthTalk Host Adapter and an engine. Package `AGENTS.md` files override this one inside their trees.

## Layout

- `impl/ts/`: the Bun workspace's TypeScript packages.
  - `ecs` (`@odgn/ecs`): the store, EDL and engine, with the memory backend. Read `impl/ts/ecs/AGENTS.md`.
  - `ecs-sqlite` (`@odgn/ecs-sqlite`): the optional SQLite backend, drivers and World file helpers.
  - `ecs-talk` (`@odgn/ecs-talk`): the NorthTalk adapter.
- `impl/elixir/`: three Mix projects, mirroring the packages: `odgn_ecs`, `odgn_ecs_sqlite` and `odgn_ecs_talk`, the last two depending on `odgn_ecs` by relative path. Each builds and tests with Mix alone.
- `spec/`: the written rules, indexed in `spec/README.md`. `spec/discrepancies.md` lists where the languages still differ; check there before taking a difference for a bug, and move an entry to Resolved when you fix it.
- `corpus/`: the shared cases every implementation runs. `corpus/README.md` has their format and the one table of which test runs each suite.
- `spec/ecs-baseline/`: the pre-extraction evidence. Its generators only run in Hero World. Don't regenerate it here.
- `examples/arcade`, `bench/`, `tools/`. `tools/interchange` passes World files between the languages: run `bun run check:interchange` after changing storage, EDL or the engine.
- `docs/adr/` and `GLOSSARY.md`: decisions and terms (`docs/agents/domain.md`).
- `docs/plans/ecs-extraction.md`: the plan this repository is following. `docs/import/`: how the code came from Hero World.

## The rule that matters most

A change to shared behaviour updates, in the same PR:

- the rule in `spec/`
- a corpus case, when one can say it
- **every** implementation

[ADR 0001](docs/adr/0001-shared-behaviour-changes-every-implementation-in-one-pr.md) lists what is shared. TypeScript-only extensions (proxies, Events, the Frame loop) are documented exceptions. Decisions about a game built on these libraries belong in that game's repository, such as Hero World.

## Workflow

- **Reviewing:** `CODING_STANDARDS.md` lists the standards sources and the docs that change with the code.

- **Setup:** `bun run setup` runs `bun install`, which turns on the git hooks in `.githooks/`, then `mix deps.get` in each Mix project.
- **Checks:** `bun run check` runs everything. `check:ts` and `check:elixir` run one language each ([docs/agents/checks.md](docs/agents/checks.md)).
- **One Mix project:** `mix deps.get`, `mix test` and `mix format`, from its directory.
- **Commit subjects and changelog fragments:** [docs/agents/commits.md](docs/agents/commits.md).
- **Issues:** GitHub Issues on `odogono/odgn-ecs` ([docs/agents/issue-tracker.md](docs/agents/issue-tracker.md); labels in [docs/agents/triage-labels.md](docs/agents/triage-labels.md)).

## Conventions

- In TypeScript, use Bun throughout: `bun`, `bunx`, `bun:test` and `bun:sqlite`.
- Files: `kebab-case.ts`. Tests sit in `src/**/__test__/*.test.ts`.
- Imports inside `ecs` are relative, not aliases, so other packages can typecheck its sources.
- Name things as `GLOSSARY.md` does.

## Sources outside this repo

- **NorthTalk:** the Script language the adapter hosts. The spec is in [odogono/odgn-talk](https://github.com/odogono/odgn-talk) under `spec/` (embedding: `09-embedding.md`), with the TypeScript host guide at `docs/embedding-typescript.md`. `odgn_ecs_talk/mix.exs` pins the `north_talk` commit, and `@odgn/ecs-talk` pins the `@northtalk/ts` release published from it (`bun run check:northtalk`).
- **Hero World:** [odogono/hero-world](https://github.com/odogono/hero-world) is where this code began, and its first consumer. Its ADRs 0001–0029 explain earlier decisions; this repo cites them as "Hero World ADR NNNN", and a bare "ADR NNNN" is in `docs/adr/`.

## Agent skills

### Issue tracker

Issues live in GitHub Issues for `odogono/odgn-ecs` (via the `gh` CLI). See `docs/agents/issue-tracker.md`.

### Triage labels

Default vocabulary: `needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`. See `docs/agents/triage-labels.md`.

### Domain docs

Single-context: one `GLOSSARY.md` and `docs/adr/` at the repo root. See `docs/agents/domain.md`.
