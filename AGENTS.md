# ODGN ECS — Agent Guidelines

An entity-component store in TypeScript and Elixir. Both default to private memory. See [Choosing a storage backend](README.md#choosing-a-storage-backend) for SQLite, Mnesia and portability. Package `AGENTS.md` files override this one inside their trees.

## Layout

- `impl/ts/`: the Bun workspace's TypeScript packages.
  - `ecs` (`@odgn/ecs`): the store, EDL and engine, with the memory backend. Read `impl/ts/ecs/AGENTS.md`.
  - `ecs-sqlite` (`@odgn/ecs-sqlite`): the optional SQLite backend, drivers and World file helpers.
  - `ecs-talk` (`@odgn/ecs-talk`): the NorthTalk adapter.
  - `edl-tools` (`@odgn/edl-tools`): the `edl` command-line authoring tools and `edl lsp` language server (ADR 0015; runs on Node and Bun).
  - `ecs-talk-tools` (`@odgn/ecs-talk-tools`): the `ecs-talk manifest` authoring CLI for Node.js and Bun.
  - `edl-vscode`: private VS Code / Cursor extension bundling syntax highlighting and `edl lsp` as a `.vsix` artifact.
- `impl/elixir/`: three Mix projects, mirroring the packages: `odgn_ecs`, `odgn_ecs_sqlite` and `odgn_ecs_talk`, the last two depending on `odgn_ecs` by relative path. Each builds and tests with Mix alone.
- `spec/`: the written rules, indexed in `spec/README.md`. `spec/discrepancies.md` lists where the languages still differ; check there before taking a difference for a bug, and move an entry to Resolved when you fix it.
- `corpus/`: the shared cases every implementation runs. `corpus/README.md` has their format and the one table of which test runs each suite.
- `spec/ecs-baseline/`: the pre-extraction evidence. Its generators only run in Hero World. Don't regenerate it here.
- `examples/arcade`, `examples/edl`, `bench/`, `tools/`. `tools/interchange` passes World files between the languages (`bun run check:interchange`), and `tools/conformance` runs generated Store-op cases across every backend (`bun run check:conformance`).
- `docs/adr/` and `GLOSSARY.md`: decisions and terms (`docs/agents/domain.md`).
- [Plans](docs/plans/README.md) link issues to stages, implementation PRs and current specs. `docs/import/`: how the code came from Hero World.

## The rule that matters most

A change to shared behaviour updates, in the same PR:

- the rule in `spec/`
- a corpus case, when one can say it
- **every** implementation

[ADR 0001](docs/adr/0001-shared-behaviour-changes-every-implementation-in-one-pr.md) lists what is shared. TypeScript-only extensions (proxies, Events, the Frame loop) are documented exceptions. Decisions about a game built on these libraries belong in that game's repository, such as Hero World.

## Workflow

- **Investigating an issue or current behaviour:** fetch `origin/main` and compare with `git rev-list --left-right --count HEAD...origin/main` before exploring. Use the requested revision or, for current behaviour, the fetched main. State which revision you checked.
- **Reviewing:** `CODING_STANDARDS.md` lists the standards sources and the docs that change with the code.
- **Setup:** `bun run setup` runs `bun install`, which turns on the git hooks in `.githooks/`, then `mix deps.get` in each Mix project.
- **Checks:** `bun run check` runs the local language checks. `check:ts` and `check:elixir` run one language each ([docs/agents/checks.md](docs/agents/checks.md)).
- **One Mix project:** `mix deps.get`, `mix test` and `mix format`, from its directory.
- **Commit subjects and changelog fragments:** [docs/agents/commits.md](docs/agents/commits.md).

## Conventions

- In TypeScript, use Bun throughout: `bun`, `bunx`, `bun:test` and `bun:sqlite`. The authoring packages `impl/ts/edl-tools` and `impl/ts/ecs-talk-tools` target both Node.js and Bun, so their runtime code uses `node:*` built-ins and `#!/usr/bin/env node` (tests still use `bun:test`).
- Files: `kebab-case.ts`. Tests sit in `src/**/__test__/*.test.ts`.
- Imports inside `ecs` are relative, not aliases, so other packages can typecheck its sources.
- Name things as `GLOSSARY.md` does.

## Sources outside this repo

- **NorthTalk:** the Script language the adapter hosts. The spec is in [odogono/odgn-talk](https://github.com/odogono/odgn-talk) under `spec/` (embedding: `09-embedding.md`), with the TypeScript host guide at `docs/embedding-typescript.md`. The adapters pin exact Hex and npm releases. `bun run check:northtalk` compares the Elixir release tag with the npm `gitHead`, then tests manifest lint and completion with that NorthTalk revision.
- **Hero World:** [odogono/hero-world](https://github.com/odogono/hero-world) is where this code began, and its first consumer. Its ADRs 0001–0029 explain earlier decisions; this repo cites them as "Hero World ADR NNNN", and a bare "ADR NNNN" is in `docs/adr/`.

## Agent skills

### Issue tracker

Read GitHub issues on `odogono/odgn-ecs` with `gh issue view <n> --json title,body,labels,comments`. See [issue tracking](docs/agents/issue-tracker.md) for creation and dependencies.

### Triage labels

[Default vocabulary](docs/agents/triage-labels.md): `needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`. See `docs/agents/triage-labels.md`.

### Domain docs

Single-context: one `GLOSSARY.md` and `docs/adr/` at the repo root. See `docs/agents/domain.md`.
