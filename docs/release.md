# Releasing

All eight packages are released together, under one version, one tag and one changelog:

| Library | Released to | As |
| --- | --- | --- |
| `@odgn/ecs`, `@odgn/ecs-sqlite`, `@odgn/ecs-talk`, `@odgn/edl-tools`, `@odgn/ecs-talk-tools` | npm | packages built by [`tools/pack`](../tools/pack/pack.ts) |
| `odgn_ecs`, `odgn_ecs_sqlite` | Hex | the core and SQLite packages ([`impl/elixir/README.md`](../impl/elixir/README.md)) |
| `odgn_ecs_talk` | Git | the tag `v<version>`, in `impl/elixir/odgn_ecs_talk`, with `north_talk` from Hex |
| `edl-vscode` | GitHub Release | `.vsix` extension built by [`impl/ts/edl-vscode/scripts/package-vsix.ts`](../impl/ts/edl-vscode/scripts/package-vsix.ts) |

Ordinary CI runs on Woodpecker ([`tools/ci`](../tools/ci/README.md)). Releasing runs on GitHub Actions:

- **[Publish](../.github/workflows/publish.yml)** runs automatically on every pushed `v*` tag (and by hand for reruns). Its `verify` job rehearses the tag once, then `npm` and `hex` pause at the `release` environment for maintainer approval before anything is published, followed by `published` verification and automatic GitHub Release creation.
- **[Release check](../.github/workflows/release-check.yml)** runs by hand on any branch or tag to rehearse without publishing.

## The checks

**`bun run release:check`** ([`tools/release/versions.ts`](../tools/release/versions.ts)) checks that the six `package.json` files (five npm packages plus the private `edl-vscode` extension) and three `mix.exs` files name one version. Two options add to it:

- **`--tag v<version>`:** the tag must be that version.
- **`--released`:** `CHANGELOG.md` must have that version's section, and no fragment may be left in `changelog/unreleased`.

**`bun run release:rehearse`** ([`tools/release/rehearse.ts`](../tools/release/rehearse.ts)) rehearses the whole release on a clean checkout, publishing nothing and logging in nowhere. It:

1. checks the versions, and with `--tag`, that the tag on origin is the commit being rehearsed;
2. runs `bun run check` and `check:northtalk`;
3. packs the npm packages, installs those very tarballs outside the workspace and uses them, and runs `npm publish --dry-run` on each;
4. builds the `edl-vscode` `.vsix` package and verifies its contents and bundled language server (`impl/ts/edl-vscode/scripts/verify-vsix.ts`);
5. builds both Hex packages and supplies those tarballs to the temporary registry.
6. installs the Elixir release in clean Mix projects, from a throwaway Hex registry and a disposable Git mirror (`tools/elixir/rehearse.sh`);
7. looks up each name on npm and Hex, and reports who holds it. It fails if the release's version is already published, or if a registry gives any answer but found or not found. No release tag may be pushed yet, unless it is rehearsing that tag.

It writes `dist/release/rehearsal.md` with the candidate commit, every step's result and each artifact's SHA-256, and keeps the artifacts beside it. The Release check uploads that folder.

### Output directories

The rehearsal's `--out` and the packer's `<outdir>` (`bun tools/pack/pack.ts <outdir>`, `dist/packages` by default) are checked before anything changes, by [`tools/release/output-directory.ts`](../tools/release/output-directory.ts). Each may be absent or empty, or hold an earlier run's files at exactly this version's names: `rehearsal.md`, `npm/<package>-<version>.tgz`, `vscode/edl-vscode-<version>.vsix` and `hex/<app>-<version>.tar` for the rehearsal, and the five tarballs for the packer. A rerun replaces those files, whether the earlier run finished or not, and removes no folder.

Anything else stops the command before it builds or writes a report, naming the path: a hidden file, another version's tarball, a folder of notes, a link, or a file where a folder goes. So does the checkout itself, or a folder that holds it, the packer's `dist/stage`, or an empty argument. Choose a new or empty directory, or move the files yourself; the commands never delete them. A dirty checkout stops the rehearsal the same way, before it writes anything.

npm tarballs are reproducible: the same commit packs the same bytes on macOS and Linux. Publish uploads the tarballs its own rehearsal checked, then checks that npm serves those bytes. Hex tarballs carry build times, so Publish builds them from the tag, and checks the published package by installing it.

## Before tagging

For 0.3.0, include the [storage migration guide](storage-migration.md) with the release notes. Confirm the new SQLite package names and rehearse all four combinations of SQLite and NorthTalk in each language.

These need someone with the accounts. Confirm each before tagging:

- [ ] **Check package ownership.** The rehearsal looks up all three npm names and checks `odgn_ecs`, `odgn_ecs_sqlite` and `odgn_ecs_talk` on Hex. The Elixir adapter still ships by Git. The separate engine and Elixir EDL packages ended with [0.1.0](#010-2026-12-15).
- [ ] **npm:** the packages are published under the `@odgn` scope, which we own. The account needs publish rights in the `@odgn` organisation, with 2FA. Store an npm granular access token, with read and write access to `@odgn`'s packages and **Bypass two-factor authentication** ticked, as the `NPM_TOKEN` secret of the GitHub environment `release`. Without the bypass, publishing from CI stops with `EOTP`, as it did for 0.1.0's first attempt. npm is restricting such tokens, which is another reason to move to trusted publishing. The packed manifests say `publishConfig.access: public`, as a scoped package is private otherwise. Trusted publishing can't create a package. After the first release, set each package's trusted publisher to this repository's `publish.yml`, then delete the token.
- [ ] **Hex:** an account that can publish `odgn_ecs` and claim or publish `odgn_ecs_sqlite`. Generate a key on hex.pm, under Dashboard → Keys, with only the API write permission, and store it as the `HEX_API_KEY` secret of `release`. Hex 2 dropped `mix hex.user key`, so the key can't be made from Mix.
- [ ] **GitHub:** create the environment `release`, with its two secrets. Make a maintainer a required reviewer, and allow only `v*` tags to deploy to it.
- [ ] **A rehearsal** of the candidate commit has passed, in CI and on a maintainer's machine.

## Releasing a version

1. **The release PR:**
   - run `bun tools/release/prepare.ts <version>`, which bumps all nine manifests (the eight packages plus `edl-vscode`), updates `impl/elixir/odgn_ecs_sqlite/README.md` and `bun.lock`, folds `changelog/unreleased/*.md` into `CHANGELOG.md` with the NorthTalk pairing intro, and deletes the folded fragments;
   - check that `bun run release:check -- --released` passes.

   Merge it.
2. **The tag:** on the merge commit, `git tag -a v<version> -m v<version>`, then push it (`git push origin v<version>`).
3. **Approve and publish:** pushing the tag starts **[Publish](../.github/workflows/publish.yml)** automatically. Its jobs:
   - **`verify`:** rehearses the tag once and uploads the checked artifacts (`rehearsal.md` and tarballs);
   - **`npm` & `hex`** pause at the `release` environment for maintainer approval:
     - **`npm`:** publishes `@odgn/ecs`, `@odgn/ecs-sqlite`, `@odgn/ecs-talk`, `@odgn/edl-tools`, then `@odgn/ecs-talk-tools`, with provenance;
     - **`hex`:** publishes `odgn_ecs` followed by `odgn_ecs_sqlite`, posting the clickable staged-release approval links in the workflow run summary;
   - **`published`:** packs all five packages from npm, compares their SHA-256 with the checked tarballs, installs and verifies them outside the workspace, then installs the Elixir release from hex.pm and the tag (`PUBLIC=1 sh tools/elixir/rehearse.sh`);
   - **`github-release`:** creates the GitHub Release for `v<version>` automatically via [`tools/release/notes.ts`](../tools/release/notes.ts) and attaches `edl-vscode-<version>.vsix`, including the `CHANGELOG.md` section, npm SHA-256 values, `.vsix` SHA-256, Hex checksums, NorthTalk pairing, and storage format.

Historical releases up to 0.3.0 are recorded below; from 0.4.0 onward, per-release checksums and notes live on [GitHub Releases](https://github.com/odogono/odgn-ecs/releases) with no separate post-release PR required.

## When publication stops partway

npm and Hex never accept a version twice, so recovery is either finishing the release or abandoning the version. Publish skips what is already published, so a rerun finishes a release.

| What happened | What to do |
| --- | --- |
| `verify` failed | Nothing is published. Fix it on `main`, delete the tag (`git push origin :refs/tags/v<version>`), and start again from the release PR. |
| `npm` or `hex` failed for a passing reason, such as the network, a token or a release left unapproved | Fix the cause, then **Re-run failed jobs** on the same run, and approve `release` again. The rerun uses `verify`'s checked artifacts, skips what is published, and runs `published` after. This finished 0.1.0, whose `npm` job first failed on a token without the 2FA bypass. |
| A new Publish run is needed after some packages are published | Set the repository variable `SKIP_PUBLISHED_CHECK=1`, which lets the rehearsal pass over what is published, and run Publish again. Remove the variable afterwards. |
| A published package is broken | Never reuse the version. Within 72 hours npm can unpublish a version that nothing depends on. Within Hex's revert window, an hour, or a day for a package's first release, Hex can revert one (`mix hex.publish --revert <version>` in that project). Otherwise deprecate it (`npm deprecate`, `mix hex.retire`). Then release a patch version through all of the steps above. |
| `published` failed | Find out what a stranger can't install, before announcing the release. Fix it with a patch version. |

The Git-released adapter lives only in the tag. Never move or delete a tag once Publish has run: a consumer's lockfile holds its commit.

## Rehearsals

| Date | Candidate | Where | Result |
| --- | --- | --- | --- |
| 2026-12-14 | `e7/ci` at `88c1f0c` ([#7](https://github.com/odogono/odgn-ecs/issues/7)) | macOS arm64: Bun 1.4.5, npm 11.21.3, Elixir 1.20.5 | passed |
| 2026-12-14 | `e7/ci` at `27d27f8` | the `odgn-ecs-ci:2026-12-14` image, Linux arm64 | passed. The npm tarballs' SHA-256 match the macOS run's. |
| 2026-12-14 | `rename/odgn-scope` at `615102d`, the `@odgn` names | macOS arm64 | passed. `@odgn/ecs`, `@odgn/ecs-talk` and `@odgn/ecs-engine` are free on npm. |
| 2026-12-15 | `v0.1.0` at `66bee85`, after publishing (`PUBLIC=1`) | macOS arm64: Bun 1.4.5, Elixir 1.20.5 | passed |
| 2026-12-17 | `main` at `6f1e985`, the 0.3.0 candidate ([#32](https://github.com/odogono/odgn-ecs/issues/32)) | macOS arm64: Bun 1.4.5, npm 11.21.3, Elixir 1.20.5 | passed |
| 2026-12-17 | `v0.3.0` at `6f1e985` | the Release check, Linux | passed. The npm tarballs' SHA-256 match the macOS run's. |
| 2026-12-18 | `chore/release-0.4.0` at `058bf1c`, the 0.4.0 candidate ([#105](https://github.com/odogono/odgn-ecs/pull/105)) | macOS arm64: Bun 1.4.5, npm 11.21.3, Elixir 1.20.5 | passed |
| 2026-12-18 | `v0.4.0` at `efd1d31` | the Release check, Linux | passed. The npm tarballs' SHA-256 match the macOS run's. |

The 0.1.0 candidate was rehearsed again in [#8](https://github.com/odogono/odgn-ecs/issues/8).

## Releases

### 0.4.0 (2026-12-18)

The tag `v0.4.0` is at [`efd1d31`](https://github.com/odogono/odgn-ecs/commit/efd1d3192aeea3f013245628feab7b51e717e15c), with its [GitHub release](https://github.com/odogono/odgn-ecs/releases/tag/v0.4.0). It pairs with NorthTalk `@northtalk/ts` 0.19.0 and `north_talk` at `4c4d32e0f3416ca8902a517ab6458123061ec41f` (reactor 0.43.0), and stores Worlds in format 2.

| Library | From | Checked |
| --- | --- | --- |
| `@odgn/ecs` | npm, with provenance | SHA-256 `4799743f63fac0c8bbcafe70fb770a394506a1b17c33e4cc881aec28eed3e96d`, the rehearsed tarball |
| `@odgn/ecs-sqlite` | npm, with provenance | SHA-256 `4fbe86e8f1bc0fbe8faf51561838c2943ab7bd569af463b0d61130d5a260f624` |
| `@odgn/ecs-talk` | npm, with provenance | SHA-256 `7951bd29bb7b7d5dd7fd465e3e75466c4e472e1151c8ce510d034fa941c6330a` |
| `odgn_ecs` | Hex | checksum `d871207dc28d360215f5fa42e8f1764b76ae548e520e9de098a4971bcd4b7cc4` |
| `odgn_ecs_sqlite` | Hex | checksum `57a69ab8c50c089beec184730658a5666a7c36b9971efd0be6b2e65b43ecc696` |
| `odgn_ecs_talk` | Git, the tag, `subdir: "impl/elixir/odgn_ecs_talk"` | locked at `efd1d31` |

Publish's [`published` job](https://github.com/odogono/odgn-ecs/actions/runs/50289997251) checked everything from the public sources on Linux, and the tarballs npm serves matched the macOS arm64 rehearsal SHA-256 values.

### 0.3.0 (2026-12-17)

The tag `v0.3.0` is at [`6f1e985`](https://github.com/odogono/odgn-ecs/commit/6f1e9856521b2a6ed2d3912c2377f5977cd400b0), with its [GitHub release](https://github.com/odogono/odgn-ecs/releases/tag/v0.3.0). It pairs with NorthTalk `@northtalk/ts` 0.17.0 and `north_talk` 0.4.0 at `f72b44b7961784d4b4867d463a06ea22f8e6175e` (reactor 0.41.0), and stores Worlds in format 2. Read the [storage migration guide](storage-migration.md) before upgrading.

| Library | From | Checked |
| --- | --- | --- |
| `@odgn/ecs` | npm, with provenance | SHA-256 `73e04686973283bdb05ef59b410a1f56bd6e2ef76b4628026ee2ffbed378b354`, the rehearsed tarball |
| `@odgn/ecs-sqlite` | npm, with provenance, its first release | SHA-256 `62f90ecf229cf37298bc0c24bab8e4ec8d7719ac308883922b0dcf641ea60505` |
| `@odgn/ecs-talk` | npm, with provenance | SHA-256 `7479a9208f269b7961ac633c5ad9bd147deff008d3c87b57c475dbee43a7fef5` |
| `odgn_ecs` | Hex | checksum `3c4adf8b8049dfc5b3f2a32e0a52610d5f191a30dd0802224d5a17f775dccad8` |
| `odgn_ecs_sqlite` | Hex, its first release | checksum `083d12403e7eacebfb8dfbb498174c7ab7b47ba14e2153b9d3977760e2ce6089` |
| `odgn_ecs_talk` | Git, the tag, `subdir: "impl/elixir/odgn_ecs_talk"` | locked at `6f1e985` |

`@odgn/ecs-engine`, `odgn_ecs_engine` and `odgn_edl` are now part of the core and were not released again.

Publish's [`published` job](https://github.com/odogono/odgn-ecs/actions/runs/50099872266) checked everything from the public sources on Linux. On macOS arm64, the tarballs npm serves matched the same SHA-256 values and passed `bun tools/pack/verify.ts`. npm warned that tokens bypassing 2FA are being restricted ([gh.io/npm-gat-bypass2fa-deprecation](https://gh.io/npm-gat-bypass2fa-deprecation)). All three packages now exist on npm, so trusted publishing can replace `NPM_TOKEN`.

### 0.1.0 (2026-12-15)

The tag `v0.1.0` is at [`66bee85`](https://github.com/odogono/odgn-ecs/commit/66bee85829d445072f10b540579de55d6b0062fe). It pairs with NorthTalk `@northtalk/ts` 0.7.0 and `north_talk` `5bae9a9938925d7609476726b4cc8b5acd33277e`, and stores Worlds in format 1.

| Library | From | Checked |
| --- | --- | --- |
| `@odgn/ecs` | npm, with provenance | SHA-256 `1c4e3f537264809864f152f7ab594cce253b56e881dc5f20591ed8c0561fb2db`, the rehearsed tarball |
| `@odgn/ecs-talk` | npm, with provenance | SHA-256 `031993fef128e73046aae338635ce2fe4efd20cf03d59d8246465e31744093f1` |
| `@odgn/ecs-engine` | npm, with provenance | SHA-256 `65883541e9a47c747a7853d2d3cac89bc0e15a8fe8683999addbf82f521070c3` |
| `odgn_ecs`, `odgn_edl` | Hex | installed alone, without NorthTalk |
| `odgn_ecs_talk`, `odgn_ecs_engine` | Git, the tag, `subdir: "impl/elixir/<app>"` | both locked at `66bee85` |

Publish's `published` job checked all of it from the public sources on Linux, and the same checks passed again on macOS arm64: `bun tools/pack/verify.ts` on the tarballs npm serves (25 checks: exports, a Step with a timer, types, one store, a Chromium Worker on sqlite-wasm in memory and OPFS, the store alone), and `PUBLIC=1 sh tools/elixir/rehearse.sh`.

[Hero World](https://github.com/odogono/hero-world) switched to it in [hero-world#344](https://github.com/odogono/hero-world/pull/344), declaring:

```jsonc
// package.json
"@odgn/ecs": "0.1.0", "@odgn/ecs-talk": "0.1.0", "@odgn/ecs-engine": "0.1.0"
```

```elixir
# mix.exs
{:odgn_ecs, "~> 0.1.0"},
{:odgn_edl, "~> 0.1.0"},
{:odgn_ecs_talk, git: "https://github.com/odogono/odgn-ecs.git", tag: "v0.1.0", subdir: "impl/elixir/odgn_ecs_talk"},
{:odgn_ecs_engine, git: "https://github.com/odogono/odgn-ecs.git", tag: "v0.1.0", subdir: "impl/elixir/odgn_ecs_engine"}
```
