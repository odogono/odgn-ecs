# The import from Hero World

How the ECS libraries, Arcade and their history came into this repository from [`odogono/hero-world`](https://github.com/odogono/hero-world). This was step 2 of the [extraction plan](../plans/ecs-extraction.md), [#1](https://github.com/odogono/odgn-ecs/issues/1). The imported files keep their Hero World paths. Moving them into this repository's layout is [#2](https://github.com/odogono/odgn-ecs/issues/2).

## Source and destination

- **Source:** Hero World at `11d23159c8c2eb1efe4df7e713d2192ec3879844` (2026-12-14). This is `e809b45`, the commit the plan reviewed, plus the baseline from [hero-world#338](https://github.com/odogono/hero-world/issues/338) and nothing else. [`spec/ecs-baseline/README.md`](../../spec/ecs-baseline/README.md) records that baseline, and [`inventory.md`](../../spec/ecs-baseline/inventory.md) lists what moves.
- **Destination:** this repository's `main` at `2d8ec49`. The plan was written at `e8e90e4`. Since then, `96e13fa` added the plan and `2d8ec49` added the agent skills. The import is a merge onto that `main`, so its README, plan and history are kept.

## What was imported

[`filter.sh`](filter.sh) cloned Hero World from GitHub at the source commit and kept only these paths with `git filter-repo` 2.47.

| Path                                                                                            | Why                                                                                          |
| ----------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| `packages/ecs`, `ecs-talk`, `ecs-engine`                                                        | the TypeScript store, NorthTalk adapter and engine                                           |
| `packages/odgn_ecs`, `odgn_edl`, `odgn_ecs_talk`, `odgn_ecs_engine`                             | the four Elixir libraries                                                                    |
| `packages/arcade`                                                                               | the example and benchmark                                                                    |
| `spec/ecs`                                                                                      | the shared cases                                                                             |
| `spec/ecs-baseline`                                                                             | the pre-extraction baseline and sample Worlds, for #5 and #6                                 |
| `test-entity/`                                                                                  | `packages/ecs` before `82f1ea2` ("chore: moved ecs into packages"), back to the first commit |
| `packages/helpers/src/{log,string,hash,file,uuid}.ts` and `__test__/{hash,string,uuid}.test.ts` | the helpers `packages/ecs` uses; `file.ts` needs `uuid.ts`                                   |

`test-entity/` is the only earlier path. Following renames back from every selected file finds no other, and all of `test-entity/` was the ECS. In `82f1ea2`, its files moved to `packages/ecs`, except its own `helpers/` (`log.ts`, `string.ts`, `trycatch.ts`), which that commit deleted and recreated in `packages/helpers`.

### What was left out

- **The rest of `packages/helpers`:** `boolean`, `diff`, `json`, `number`, `random`, `time`, `try-catch`, `password` (with its word list), and the package's own config. The ECS doesn't use them.
- **Parts of `string.ts`:** it also holds string helpers the ECS doesn't use, such as `slug` (`github-slugger`). The import keeps whole files, so #3 trims it when it internalises the four functions.
- **Everything else in Hero World:** Mua and its packages, `spec/mua`, the root config, CI, tools, docs and ADRs. The ADRs stay there, as the plan says, and are linked as provenance.

## How the history was rewritten

The commits keep their authors, author and commit dates, and order. Two things changed in each message:

- **Issue references:** a Hero World issue or PR number, such as `(#113)`, became `odogono/hero-world#113`. Left bare, it would link to, and add a reference on, this repository's own issue of that number.
- **A trailer:** a `Hero-World-Commit: <sha>` line names the commit it came from.

| Hero World commits up to the source | Count                      |
| ----------------------------------- | -------------------------- |
| Kept, touching a selected path      | 216                        |
| Dropped, touching none              | 125                        |
| Total                               | 341, with no merge commits |

- **[`commit-map.tsv`](commit-map.tsv)** maps every source commit to its imported commit, or `-` if it was dropped.
- **Mixed-purpose commits:** 100 of the 216 also changed Hero World files outside the selection, such as Mua features that touched the ECS too. Their messages still describe the whole change, but only the selected files came across. **[`mixed-commits.tsv`](mixed-commits.tsv)** lists each one: how many files were kept and dropped, and the top-level paths that were dropped.

## Verification

- **The tree:** at the merge, `git ls-tree -r` of the imported paths is identical, mode, blob and path, to Hero World's at the source commit. There are 263 files, with the per-package counts in `inventory.md`.
- **History through the rename:** `git log --follow packages/ecs/.gitignore` reaches `b70d773`, "chore: initial checkin" (2025-08-20), through `test-entity/.gitignore`. `git blame -M -C` credits its lines to that commit. `packages/ecs/src/types.ts` follows back to 2025-08-21.
- **Authors and dates:** match the source commit for commit. Every imported commit is by Alex Veenendaal, from 2025-08-20 to 2026-12-14.
- **Hero World is unchanged:** nothing was pushed to it, and the filter ran in a throwaway clone.

## Doing it again

```sh
sh docs/import/filter.sh   # writes /tmp/ecs-import/source
git fetch /tmp/ecs-import/source main:refs/remotes/hero-world/main
git merge --no-ff --allow-unrelated-histories hero-world/main
```

`git filter-repo` is deterministic, so the same source commit and script give the same commits.

If Hero World changes these paths before the release, bring those changes across as ordinary commits, as the plan says, rather than re-importing.
