# Coding standards

Read during review. Linting, formatting, types, commit subjects, changelog fragments, ADR numbers and the doc index are checked by `bun run check` and the git hooks ([`docs/agents/checks.md`](docs/agents/checks.md)), so leave those to the tools.

## Sources

| Standard | Where |
| --- | --- |
| A change to shared behaviour updates the spec rule, a corpus case and every implementation in one PR, with the TypeScript-only exceptions listed | [ADR 0001](docs/adr/0001-shared-behaviour-changes-every-implementation-in-one-pr.md) |
| A difference between the languages is either fixed or listed, and a fix moves its entry to Resolved | [`spec/discrepancies.md`](spec/discrepancies.md) |
| The PR description links the relevant issue or plan when one exists and identifies the stage for staged work | [PR guidance](docs/agents/commits.md) |
| Names follow the glossary, including its _Avoid_ lists | [`GLOSSARY.md`](GLOSSARY.md), [`docs/agents/domain.md`](docs/agents/domain.md) |
| A storage format change brings its upgrade step and an older-format fixture, and its notes say it can't be rolled back | [ADR 0002](docs/adr/0002-the-storage-format-is-versioned-apart-from-the-packages.md) |
| Corpus case shapes | [`corpus/README.md`](corpus/README.md) |
| One fragment per `feat`, `fix` or `perf` PR, matching the title; `breaking: true` when it breaks | [`changelog/README.md`](changelog/README.md), [`docs/agents/commits.md`](docs/agents/commits.md) |
| Package conventions | [`impl/ts/ecs/AGENTS.md`](impl/ts/ecs/AGENTS.md) and the root [`AGENTS.md`](AGENTS.md) |
| Earlier decisions: a bare "ADR NNNN" is in [`docs/adr/`](docs/adr); "Hero World ADR NNNN" is in [Hero World](https://github.com/odogono/hero-world/tree/11d23159c8c2eb1efe4df7e713d2192ec3879844/docs/adr) | both |

## Docs that change with the code

When the diff does the left-hand thing, the PR also updates the right-hand doc. A doc the diff leaves stale is a finding even though the doc isn't in the diff; anchor the comment on the code that made it stale.

| The diff | Also update |
| --- | --- |
| implements a stage of a [plan](docs/plans/README.md) | the stage’s status, implementation PR and current spec link in that plan. Date earlier behaviour by version or commit. Update the index when the plan finishes |
| adds or changes a public TypeScript export of `@odgn/ecs` | [`impl/ts/ecs/docs/api.md`](impl/ts/ecs/docs/api.md) |
| adds or changes an engine option, Step input or engine function | [`impl/ts/ecs/docs/engine.md`](impl/ts/ecs/docs/engine.md) and [`impl/elixir/odgn_ecs/ENGINE.md`](impl/elixir/odgn_ecs/ENGINE.md) |
| changes EDL syntax or behaviour | [`impl/ts/ecs/docs/EDL.md`](impl/ts/ecs/docs/EDL.md) and [`impl/elixir/odgn_ecs/EDL.md`](impl/elixir/odgn_ecs/EDL.md) |
| changes an `@odgn/ecs-sqlite` or `odgn_ecs_sqlite` export | that package's `README.md` |
| introduces a domain term (a new concept, record or table name) | [`GLOSSARY.md`](GLOSSARY.md) |
| adds a corpus suite, runner or backend | the table in [`corpus/README.md`](corpus/README.md); the spec chapter's area row in [`spec/README.md`](spec/README.md) |
| adds, moves or splits a package or Mix project | Layout in [`AGENTS.md`](AGENTS.md), [`impl/elixir/README.md`](impl/elixir/README.md), the scripts in `package.json` |
| makes a breaking change to a public API | a migration note in the changelog fragment, and any guide an ADR asks for |
| changes a code path that a doc comment describes | the doc comment, in both languages |
