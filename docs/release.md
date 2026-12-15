# Releasing

All seven libraries are released together, under one version, one tag and one changelog:

| Library | Released to | As |
| --- | --- | --- |
| `@odgn/ecs`, `@odgn/ecs-talk`, `@odgn/ecs-engine` | npm | packages built by [`tools/pack`](../tools/pack/pack.ts) |
| `odgn_ecs`, `odgn_edl` | Hex | packages built in release mode ([`impl/elixir/README.md`](../impl/elixir/README.md)) |
| `odgn_ecs_talk`, `odgn_ecs_engine` | Git | the tag `v<version>`, a subdirectory each, until [NorthTalk is on Hex](https://github.com/odogono/odgn-talk/issues/1983) |

Ordinary CI runs on Woodpecker ([`tools/ci`](../tools/ci/README.md)). Releasing runs on GitHub Actions, in two separate workflows:

- **[Release check](../.github/workflows/release-check.yml)** publishes nothing. It runs on every pushed `v*` tag, and by hand on any branch.
- **[Publish](../.github/workflows/publish.yml)** runs only by hand, on a tag, and only after the `release` environment approves it.

## The checks

**`bun run release:check`** ([`tools/release/versions.ts`](../tools/release/versions.ts)) checks that the three `package.json` and four `mix.exs` files name one version. Two options add to it:

- **`--tag v<version>`:** the tag must be that version.
- **`--released`:** `CHANGELOG.md` must have that version's section, and no fragment may be left in `changelog/unreleased`.

**`bun run release:rehearse`** ([`tools/release/rehearse.ts`](../tools/release/rehearse.ts)) rehearses the whole release on a clean checkout, publishing nothing and logging in nowhere. It:

1. checks the versions, and with `--tag`, that the tag on origin is the commit being rehearsed;
2. runs `bun run check` and `check:northtalk`;
3. packs the npm packages, installs those very tarballs outside the workspace and uses them, and runs `npm publish --dry-run` on each;
4. builds the two Hex packages in release mode;
5. installs the Elixir release in clean Mix projects, from a throwaway Hex registry and a disposable Git mirror (`tools/elixir/rehearse.sh`);
6. looks up each name on npm and Hex, and reports who holds it. It fails if the release's version is already published, or if a registry gives any answer but found or not found. No release tag may be pushed yet, unless it is rehearsing that tag.

It writes `dist/release/rehearsal.md` with the candidate commit, every step's result and each artifact's SHA-256, and keeps the artifacts beside it. The Release check uploads that folder.

npm tarballs are reproducible: the same commit packs the same bytes on macOS and Linux. Publish uploads the tarballs its own rehearsal checked, then checks that npm serves those bytes. Hex tarballs carry build times, so Publish builds them from the tag, and checks the published packages by installing them.

## Before the first release

These need someone with the accounts. Confirm each before tagging:

- [ ] **The names are free, or ours.** On 2026-12-14 no one held `@odgn/ecs`, `@odgn/ecs-talk` or `@odgn/ecs-engine` on npm, or `odgn_ecs`, `odgn_edl`, `odgn_ecs_talk` or `odgn_ecs_engine` on Hex. Every rehearsal looks each name up again and reports who holds it, if anyone. It fails only if the release's version is already published, so read its report to check a held name is ours.
- [ ] **npm:** the packages are published under the `@odgn` scope, which we own. The account needs publish rights in the `@odgn` organisation, with 2FA. Store an npm granular access token, with read and write access to `@odgn`'s packages, as the `NPM_TOKEN` secret of the GitHub environment `release`. The packed manifests say `publishConfig.access: public`, as a scoped package is private otherwise. Trusted publishing can't create a package. After the first release, set each package's trusted publisher to this repository's `publish.yml`, then delete the token.
- [ ] **Hex:** an account that will own `odgn_ecs` and `odgn_edl`. Generate a key on hex.pm, under Dashboard → Keys, with only the API write permission, and store it as the `HEX_API_KEY` secret of `release`. Hex 2 dropped `mix hex.user key`, so the key can't be made from Mix.
- [ ] **GitHub:** create the environment `release`, with its two secrets. Make a maintainer a required reviewer, and allow only `v*` tags to deploy to it.
- [ ] **A rehearsal** of the candidate commit has passed, in CI and on a maintainer's machine.

## Releasing a version

1. **The release PR:**
   - bump the version in all seven manifests;
   - run `bun tools/release/prepare.ts`, which folds `changelog/unreleased` into `CHANGELOG.md` and deletes the fragments;
   - check that `bun run release:check -- --released` passes.

   Merge it.
2. **The tag:** on the merge commit, `git tag -a v<version> -m v<version>`, then push it. The Release check runs on the tag. Wait for it to pass, and read its `rehearsal.md`.
3. **Publish:** run **Publish**, choosing the tag `v<version>` under "Use workflow from". The `release` environment accepts only `v*` tags, so a run from `main` is refused. Give the tag twice, as `tag` and `confirm`, and approve the environment. Its jobs:
   - **`verify`:** rehearses the tag again, and uploads the artifacts;
   - **`npm`:** publishes `@odgn/ecs`, then `@odgn/ecs-talk`, then `@odgn/ecs-engine`, with provenance;
   - **`hex`:** publishes `odgn_ecs`, then `odgn_edl`;
   - **`published`:** packs the three packages from npm and compares their SHA-256 with the checked tarballs. It installs and uses them outside the workspace, then installs the Elixir release from hex.pm and the tag (`PUBLIC=1 sh tools/elixir/rehearse.sh`).
4. **Release notes:** a GitHub release for the tag, with its `CHANGELOG.md` section, the commit, the NorthTalk pairing (`@northtalk/ts` and the `north_talk` commit) and the storage format (format 1, [ADR 0002](adr/0002-the-storage-format-is-versioned-apart-from-the-packages.md)).

## When publication stops partway

npm and Hex never accept a version twice, so recovery is either finishing the release or abandoning the version. Publish skips what is already published, so a rerun finishes a release.

| What happened | What to do |
| --- | --- |
| `verify` failed | Nothing is published. Fix it on `main`, delete the tag (`git push origin :refs/tags/v<version>`), and start again from the release PR. |
| Some npm packages are published, and one failed for a passing reason, such as the network or a token | Set the repository variable `SKIP_PUBLISHED_CHECK=1`, which lets the rehearsal pass over what is published, and run Publish again. Remove the variable afterwards. |
| Hex failed after npm published | Run Publish again, with `SKIP_PUBLISHED_CHECK=1`. Hex publishes `odgn_ecs` before `odgn_edl`, which requires it. |
| A published package is broken | Never reuse the version. Within 72 hours npm can unpublish a version that nothing depends on. Within Hex's revert window, an hour, or a day for a package's first release, Hex can revert one (`mix hex.publish --revert <version>` in that project). Otherwise deprecate it (`npm deprecate`, `mix hex.retire`). Then release a patch version through all of the steps above. |
| `published` failed | Find out what a stranger can't install, before announcing the release. Fix it with a patch version. |

The Git-released libraries live only in the tag. Never move or delete a tag once Publish has run: a consumer's lockfile holds its commit.

## Rehearsals

| Date | Candidate | Where | Result |
| --- | --- | --- | --- |
| 2026-12-14 | `e7/ci` at `88c1f0c` ([#7](https://github.com/odogono/odgn-ecs/issues/7)) | macOS arm64: Bun 1.4.5, npm 11.21.3, Elixir 1.20.5 | passed |
| 2026-12-14 | `e7/ci` at `27d27f8` | the `odgn-ecs-ci:2026-12-14` image, Linux arm64 | passed. The npm tarballs' SHA-256 match the macOS run's. |
| 2026-12-14 | `rename/odgn-scope` at `615102d`, the `@odgn` names | macOS arm64 | passed. `@odgn/ecs`, `@odgn/ecs-talk` and `@odgn/ecs-engine` are free on npm. |

The release's own candidate is rehearsed again in [#8](https://github.com/odogono/odgn-ecs/issues/8).
