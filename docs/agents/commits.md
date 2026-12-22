# Commits and the changelog

PRs are squash-merged, so a PR's title becomes the commit on `main`. The exception was the import from Hero World, merged with a merge commit to keep its history ([docs/import](../import/hero-world.md)). Every PR title must follow the format below, and a PR needs a changelog fragment for the changes a reader of the changelog would want to hear about. [Woodpecker](../../.woodpecker/conventions.yaml) checks both on PRs. Link the issue or [plan](../plans/README.md) in the PR description whenever one exists. For staged work, name the stage and reserve closing keywords for the final PR. A `commit-msg` hook checks local commits' format. A `pre-push` hook checks that a fragment matches the branch's `feat`, `fix` or `perf` commits and that new ADR numbers are free on `origin/main`, then runs `bun run check` ([checks.md](checks.md)). After a pull, rebase or branch switch that changes `bun.lock`, the `post-merge`, `post-rewrite` and `post-checkout` hooks rerun `bun install --frozen-lockfile`, as they do in a worktree with no `node_modules`. All of them live in [`.githooks/`](../../.githooks/), and `bun install` turns them on.

## Subject format

```text
type(scope)!: lowercase imperative description (#issue)
```

- **type**, one of:
  - `feat`: a new or changed behavior.
  - `fix`: a behavior that was wrong.
  - `perf`: the same behavior, faster or smaller.
  - `refactor`, `docs`, `test`, `build`, `ci`, `chore`, `revert`: no change a user would notice.
- **scope**, optional: the part of the libraries, in both languages:
  - `store`: `@odgn/ecs` and `odgn_ecs`
  - `edl`: EDL in `@odgn/ecs/edl` and `OdgnEdl` in `odgn_ecs`
  - `talk`: the NorthTalk adapters
  - `engine`: the engines
  - `examples`: `examples/` and `bench/`
  - `spec`: `spec/` and `corpus/`
  - `repo`: CI, `tools/`, docs and workspace changes
- **!**, before the colon, marks a breaking change. A `BREAKING CHANGE: ...` line in the PR body does too.
- The description starts with a lowercase letter and doesn't end with a full stop. End it with the issue it closes, as `(#9)`.

Examples:

```text
feat(edl): let EDL leave out the commas between entries (#24)
fix(store): keep unsaved component changes across a query (#20)
refactor(engine)!: rename the Step's result
ci(repo): enforce Conventional Commit titles and changelog fragments
```

The hook lets through `fixup!`, `squash!` and `amend!` commits, and the merge and revert commits git writes itself.

## When a changelog fragment is needed

A PR whose title is `feat`, `fix` or `perf`, or marks a breaking change, adds a fragment under `changelog/unreleased/` whose type and scope match the title. The file name is any slug, such as `edl-optional-commas.md`:

```md
---
type: feat
scope: edl
---

Let EDL leave out the commas between entries.
```

Copy `type` and `scope` from your PR title, and format only your own fragment (`bunx prettier --write changelog/unreleased/<slug>.md`), and leave `scope` out when the title has none. Write the entry for a reader of the changelog. [The fragment format](../../changelog/README.md) covers `breaking: true`. There is no way to skip this: a change with nothing worth recording has the wrong type, so retitle it.

To see the unreleased changelog, run `bun run changelog`.

To check a PR the way CI does, run:

```sh
PR_TITLE="feat(edl): add x" BASE_REF=main bun tools/commits/check.ts pr
```

`BASE_REF` is the branch name (`main`), without `origin/`; the checker adds the remote prefix.
