# Extract the ECS libraries from Hero World

> This plan records the 0.1.0 extraction. [ADR 0003](../adr/0003-package-the-store-edl-and-engine-together.md) describes the subsequent package changes.

Stages 5, 7 and 8 belong to Hero World. See the [implementation issues](#implementation-issues) for its side of the cutover.

| Stage | Implementation | Current rules |
| --- | --- | --- |
| 1–2. Baseline and import | Merged [#10](https://github.com/odogono/odgn-ecs/pull/10) | [Specification](../../spec/README.md) |
| 3. Standalone layout and packages | Merged [#12](https://github.com/odogono/odgn-ecs/pull/12), [#13](https://github.com/odogono/odgn-ecs/pull/13) | [Packages](../../README.md#packages) |
| 4. Interchange, Arcade and CI | Merged [#14](https://github.com/odogono/odgn-ecs/pull/14), [#15](https://github.com/odogono/odgn-ecs/pull/15), [#16](https://github.com/odogono/odgn-ecs/pull/16) | [Storage](../../spec/storage.md) |
| 6. Release 0.1.0 | Merged [#17](https://github.com/odogono/odgn-ecs/pull/17), [#18](https://github.com/odogono/odgn-ecs/pull/18), [#19](https://github.com/odogono/odgn-ecs/pull/19) | [Release process](../release.md) |

**Status** — Planned, 14 December 2026. The 12 implementation issues are open. Start with [Hero World #338](https://github.com/odogono/hero-world/issues/338).

**Goal** — Release ODGN ECS 0.1.0 as an independent MIT-licensed library. A developer can use the SQLite store without NorthTalk, build a World from EDL, or add scripting and the engine. Hero World becomes the first external consumer. Its server and browser must keep opening existing Worlds.

**Completion test** — From clean, separate checkouts, ODGN ECS passes its own checks without Hero World present. Hero World installs the released dependencies without a sibling checkout, runs its server and offline browser tests, and builds its release image. Only ODGN ECS contains the maintained libraries and shared ECS tests.

## Scope and ownership

The source reviewed was [Hero World at e809b45](https://github.com/odogono/hero-world/tree/e809b45f4b7d167a379e46f66a76b23951bcc43b). The destination started at [e8e90e4](https://github.com/odogono/odgn-ecs/commit/e8e90e49d32d4018d1784ae6608efd9ed2c318a0). Record the actual source and destination commits when work starts. Hero World is a bare repository locally. Use a checkout based on the current remote main branch. Local main was behind at review time.

| Hero World source | ODGN ECS destination | Public package or role |
| --- | --- | --- |
| `packages/ecs` | `impl/ts/ecs` | `odgn-ecs`, including the `odgn-ecs/edl` export |
| `packages/ecs-talk` | `impl/ts/ecs-talk` | `odgn-ecs-talk` |
| `packages/ecs-engine` | `impl/ts/ecs-engine` | `odgn-ecs-engine` |
| `packages/odgn_ecs` | `impl/elixir/odgn_ecs` | `odgn_ecs` |
| `packages/odgn_edl` | `impl/elixir/odgn_edl` | `odgn_edl` |
| `packages/odgn_ecs_talk` | `impl/elixir/odgn_ecs_talk` | `odgn_ecs_talk` |
| `packages/odgn_ecs_engine` | `impl/elixir/odgn_ecs_engine` | `odgn_ecs_engine` |
| `spec/ecs` | `corpus/` and `spec/` | Executable cases and written rules respectively |
| `packages/arcade` | `examples/arcade/` | Playable browser example and deterministic benchmark |
| Selected `packages/helpers` functions and tests | Internal modules in `impl/ts/ecs` | No additional public dependency |

Keep the seven package boundaries, APIs, module names and TypeScript subpath exports. The two private TypeScript package names change as shown. Keep Systems in the store. The engine owns Steps, Delivery, World time, timers and waiting inputs. The host drives the clock. NorthTalk remains an external dependency.

Hero World retains Mua's gameplay, accounts, services, Scripts, application tables, server, client, local Worker, `spec/mua` and the general helpers package. Move the Base Verbs integration check from `packages/ecs/src/edl/__test__/includes.test.ts` into Hero World's tests. Retain a small standalone named-root include case in ECS. An ECS checkout must never need Mua fixtures.

Use root `tools/` for checks and release scripts, `bench/` for benchmark tooling, and `docs/adr/` and `GLOSSARY.md` for decisions and terms. Keep one copy of Arcade's simulation. Reserve `impl/go/` in the documented layout. Go implementation, Node.js SQLite support, API redesign and changes to the on-disk format are outside this extraction.

## The compatibility contract

The written specification and executable cases define shared behaviour. Each language can have an idiomatic API. Changes to shared behaviour update the relevant specification, cases and every supported implementation in the same PR. Document language-specific extensions, including TypeScript proxies, Events and the free-running Frame loop.

Start with a chapter index and the storage contract. Bring across existing guidance, fix its links and distinguish documented guarantees from gaps. Use [Hero World ADRs 0017–0022](https://github.com/odogono/hero-world/tree/e809b45f4b7d167a379e46f66a76b23951bcc43b/docs/adr) and the earlier migration decisions as provenance. Retain Hero World's historical decisions in place.

| Specification area | Evidence required for 0.1.0 |
| --- | --- |
| Entities, components, types and references | Reopen definitions, defaults, typed values and references. Check deletes and constraints. |
| Queries, transactions and changes | Run the original query and change cases, including savepoints. Check fresh change tracking after reopening. |
| Systems | Check due order and persisted last-run times across restarts. |
| SQLite storage | Document tables, JSON encodings, units, ownership, constraints, supported value ranges and temporary state. Verify file exchange in both directions. |
| EDL parsing, Build and Migration | Add shared cases for references, includes, inheritance, edits during play, deleted names and rollback. Compare language-neutral results. |
| NorthTalk and the engine | Run the original Step cases. Check World time, durable timer arguments and waiting inputs after restart. |

### File interchange

1. Generate small, deterministic Worlds with the pre-extraction implementations. Record the source commit, generator, inputs and expected state. Use synthetic data. Keep these baselines independent of the candidate code.
2. Run TypeScript → Elixir → TypeScript and Elixir → TypeScript → Elixir. The first writer creates and closes the World. The second reads it, changes values, applies an EDL migration and closes it. The original writer reopens it and verifies the result. Exchange a closed database or a consistent SQLite export.
3. Exercise both Bun SQLite and browser SQLite WASM. Include browser export and reload in a real Worker. Compare logical state and required schema, allowing SQLite file bytes to differ. Verify host-owned tables survive. Check that temporary change records do not persist.
4. Preserve existing upgrade paths. Elixir upgrades old `talk_timer` entities and `edl_definition_name` records. Hero World retains its own legacy table migrations. New runtimes start with the documented current format. ECS interchange does not imply that server accounts and offline saves are interchangeable.
5. Describe a storage format version independent of the package release. Define how to identify today's unversioned layout, handle future versions and migrate safely in an ADR. Defer writing a version marker or changing the schema to a separate reviewed change.

**When implementations disagree**, capture a minimal reproducer, decide the intended rule and add the regression case with the correction. Record unresolved differences individually. For example, inspect quoted `"$foo"` versus bare `$foo` in EDL. Source inspection suggests the parsers may treat them differently. Verify this before changing either implementation. Data loss, regressions in baseline Worlds and failures of required interchange cases block the switch.

## Migration sequence

Each phase has an exit condition. Keep Hero World authoritative for fixes until the switch. Record changes to the selected paths after the baseline commit and bring them across before tagging. If a late fix lands, repeat the affected checks against the exact candidate.

### 1. Establish the baseline

Record the source revision, tool versions, lockfiles, test counts and existing failures. Run Hero World's setup, root checks, NorthTalk pin check, Mix tests, Chromium journeys and Docker build. Capture the six existing shared JSON files across queries, changes, Systems and Steps, plus representative SQLite fixtures and an Arcade benchmark run.

**Exit** — A second checkout can reproduce the baseline. Existing failures are documented separately from extraction regressions.

### 2. Import history without rewriting either repository

Filter a disposable clone of the pinned source. Include the selected paths above, the early `test-entity/` tree before `82f1ea2`, and relevant predecessor paths discovered through rename history. Select helper history narrowly. Inspect the resulting history for unrelated files. Keep an old-to-new commit map and record where mixed-purpose history was excluded.

Merge the filtered history on a destination branch descended from the existing ODGN ECS main branch. Preserve the destination README and plan. Keep the layout moves separate from behaviour and packaging edits. Avoid squashing the imported commits when landing this branch.

**Exit** — Compare the imported tree with the source manifest before adaptations. Check sample authors, dates, history and blame through the old TypeScript path. Both original histories remain available and Hero World is unchanged.

### 3. Make the library self-contained

- Set up a private Bun workspace for TypeScript and examples. Keep the four Mix projects independently buildable. Update all corpus paths in the store and engine runners. Fail checks that discover zero cases or silently omit a required runtime.
- Internalise `createLog`, `toCamelCase`, `toSnakeCase` and `murmurHash` with tests. Keep temporary-file helpers in test support. Check generators too. Declare SQLite WASM and other runtime dependencies where used. Audit stale generator commands and verify regeneration from the Peggy grammar.
- Build ESM and declarations for every supported export. Keep Bun SQLite lazily loaded. Verify browser bundling, WASM and Worker assets. Run Arcade's tests, benchmark and Chromium journey from its new home.
- Add the MIT licence, attribution, README quick starts, glossary, ADRs, agent instructions, conventional commits and changelog fragments. Explain how to install only the store in each language.
- Keep the existing NorthTalk pairing for extraction. The baseline is `@northtalk/ts@0.7.0` and Elixir Git revision `5bae9a9938925d7609476726b4cc8b5acd33277e`. Check every adapter and engine, and validate direct Mua dependencies against the same pairing. Missing expected pins must fail.

**Exit** — A clean ECS clone passes its checks with no neighbouring repositories. A store-only consumer needs neither NorthTalk nor the engine.

### 4. Verify packages and interoperability

Provide `bun run check` at the root and separate documented Bun and Mix entry points. Run Woodpecker checks for conventions, formatting, lint, types, compilation with warnings as errors, tests, shared cases, database interchange and Chromium. Use GitHub Actions for release checks and publication. Keep the network-dependent NorthTalk check explicit.

Install built npm tarballs in an empty consumer outside the workspace. Exercise public imports, declarations, browser assets and runtime behaviour. Verify the dependency graph has no private helpers, workspace references or accidental duplicate stores. Exercise direct store-only and full-engine installs.

Rehearse the first Elixir release before the public packages or tag exist. Build the store and EDL packages in dependency order against a temporary local Hex repository. Use a disposable Git mirror with a local release tag for the adapter and engine. Test the published dependency declarations in a clean Mix consumer with those sources, without relying on sibling paths. Keep rehearsal credentials, configuration and tags out of the release.

**Exit** — The package tests and compatibility checks above pass. A developer can reproduce them without access to the original workspace.

### 5. Test an unpublished candidate in Hero World

Provide explicit enable and disable commands for a local ECS checkout, accepting a path so worktrees work too. Use built npm tarballs and coordinated Mix path overrides for all four applications. Support the same operation in a disposable CI checkout. Preserve unrelated local edits. Disabling overrides restores the released dependency graph.

Prepare the Hero World switch on a branch. Update `mua-world` and `mua-local` imports and manifests, `mua_world` and `mua_server` Mix dependencies, lockfiles, aliases, Worker bundling, root scripts, typecheck lists, Elixir tooling and the NorthTalk checker. Exclude the old packages from workspace resolution. Run CI with their directories absent and report the resolved dependency locations. Remove the Dockerfile's four library copy steps and adapt its dependency installation.

For the candidate image, stage the packed npm artifacts and Mix sources in a disposable build context with relative paths. Run the release-backed build in phase 7 without that staging step.

**Exit** — The candidate passes Hero World's Bun and Mix checks, Mua command and protocol cases, server startup and restart, browser client, offline Worker, preview, save/load and Docker release build. Exercise a pre-extraction World and a backup restore on disposable data. Confirm switching local overrides off leaves no machine-specific paths or lockfile edits.

### 6. Release 0.1.0

Use one changelog, version and release tag, `v0.1.0`, for all seven packages. Confirm names, publishing access and registry setup before tagging. Check the version against every built manifest. If the reviewed commit changes after rehearsal, rerun the affected package and integration checks before tagging. Record the source revision, NorthTalk pairing and supported storage layout in the release notes.

| Channel | First release |
| --- | --- |
| npm | Publish `odgn-ecs`, then `odgn-ecs-talk`, then `odgn-ecs-engine`. Use exact matching internal versions. Check the tarballs again from the registry. |
| Hex | Publish `odgn_ecs`, then `odgn_edl` depending on the released store. Build and verify each from a clean consumer. |
| Git for Elixir | Install the adapter from the matching ECS tag and its Mix subdirectory. Its NorthTalk dependency comes from Hex. |

[Hex's production dependency rules](https://hex.pm/docs/publish#dependencies) exclude Git and path dependencies. Ensure the release configuration replaces sibling paths throughout the dependency graph. Use the same repository URL, tag and subdirectory wherever the adapter is declared. Lock the adapter and engine to the same commit in the consumer. Verify [Mix subdirectory resolution](https://hexdocs.pm/mix/Mix.Tasks.Deps.html) in a clean checkout. Keep local development overrides separate. Move the remaining two applications to Hex when their dependencies qualify.

**Exit** — A fresh consumer can install the entire release using documented public sources. Verify all versions and resolved commits. If publication is partial, keep Hero World on its current working dependencies and follow the recovery steps below.

### 7. Switch Hero World to releases

Replace candidate overrides with exact released versions and pinned Git revisions. Regenerate lockfiles. Update both GitHub Actions and Woodpecker jobs and their caches. Run the phase 5 checks again from a clean checkout with no ECS sibling or local package caches. Confirm the release image builds using only its declared inputs.

**Exit** — The release-backed branch passes both CI systems, including the Docker build where supported. Retain the last working Hero World revision, image and tested backup procedure.

### 8. Remove transferred copies

Remove the seven source trees, Arcade, ECS corpus and obsolete workspace configuration from Hero World. Keep Mua integration cases, general helpers and historical ADRs. Update development docs to point to ODGN ECS. Search tracked files for stale source paths, old import names, CI filters and Docker references. Distinguish historical mentions from active dependencies.

Land phases 7 and 8 as separately reviewable commits in one Hero World PR once the final checks pass. After merge, direct all library changes to ODGN ECS.

**Exit** — Both repositories pass from clean checkouts. The original ECS code is recoverable from Git history and no longer participates in Hero World's build.

## Recovery and risks

| Failure | Response |
| --- | --- |
| Filtered history drops files or includes unrelated material | Rebuild the import in the disposable clone and compare the manifest before merging. Never rewrite Hero World or force-update destination main. |
| An upstream ECS fix arrives after the baseline | Reconcile the source diff, record the new baseline and rerun affected checks before release. |
| A package only works inside the workspace | Inspect resolved paths, package contents, declarations and Worker assets. Block publication until the isolated install passes. |
| An interchange test loses data or changes behaviour | Preserve the failing synthetic file, stop the switch and resolve the rule with a shared case. Do not introduce a format migration as a workaround. |
| Only part of the release publishes | Check what is available against the tagged artifacts. Retry missing packages from the same tag if unchanged. If contents must change, issue a new coordinated patch release. Never move a published tag. |
| A regression appears after the switch | Revert the Hero World cutover PR or redeploy the previous image. Verify it reopens a copy of the current World. Preserve the latest database before any restore. Use a tested backup only if necessary and account for subsequent play. |

## Implementation issues

**ECS-** identifies ODGN ECS issues and **HW-** identifies Hero World issues. GitHub tracks the dependencies across both repositories. Each issue inherits its phase’s exit checks.

| Issue | Work and acceptance evidence | Depends on |
| --- | --- | --- |
| [HW-1 · #338](https://github.com/odogono/hero-world/issues/338) | Capture baseline revision, tests, sample Worlds, browser saves and benchmark results. | — |
| [ECS-1 · #1](https://github.com/odogono/odgn-ecs/issues/1) | Import selected history, compare tree manifests and retain the commit map. | HW-1 |
| [ECS-2 · #2](https://github.com/odogono/odgn-ecs/issues/2) | Establish layout, licence, tooling, documentation and independent language checks. | ECS-1 |
| [ECS-3 · #3](https://github.com/odogono/odgn-ecs/issues/3) | Decouple TypeScript, internalise helpers, verify generators and test packed ESM and declarations. | ECS-2 |
| [ECS-4 · #4](https://github.com/odogono/odgn-ecs/issues/4) | Prepare the four Mix projects, test Hex and Git dependency resolution and verify NorthTalk pins. | ECS-2 |
| [ECS-5 · #5](https://github.com/odogono/odgn-ecs/issues/5) | Document storage, transfer the existing corpus and add EDL and bidirectional file tests. | ECS-2, HW-1 |
| [ECS-6 · #6](https://github.com/odogono/odgn-ecs/issues/6) | Move Arcade and prove the browser example, benchmark and Worker tests run independently. | ECS-3 |
| [ECS-7 · #7](https://github.com/odogono/odgn-ecs/issues/7) | Automate standalone checks and release validation. Run a publishing dry run and check account access. | ECS-3–ECS-6 |
| [HW-2 · #339](https://github.com/odogono/hero-world/issues/339) | Preserve Mua integration coverage and implement reversible local overrides and candidate CI. | ECS-3, ECS-4 |
| [HW-3 · #340](https://github.com/odogono/hero-world/issues/340) | Prepare the dependency switch and prove the unpublished candidate passes the integration and image checks. | HW-2, ECS-7 |
| [ECS-8 · #8](https://github.com/odogono/odgn-ecs/issues/8) | Reconcile final source changes, tag 0.1.0, publish and verify clean external installs. | HW-3 |
| [HW-4 · #341](https://github.com/odogono/hero-world/issues/341) | Pin released dependencies, remove transferred copies, verify rollback and merge the cutover. | ECS-8, HW-3 |

### Follow-up work

- Complete the remaining specification chapters and resolve recorded behavioural differences with shared cases.
- Implement independent storage format versioning under its own ADR and compatibility tests.
- Publish the Elixir adapter and engine on Hex once NorthTalk permits it.
- Start Go under `impl/go/` with the store, queries, transactions and Systems. Build a corpus runner and exchange SQLite files with both existing implementations. Track supported capabilities explicitly. Add each to the same-PR rule when it passes conformance. Plan EDL, the adapter and the engine as later milestones.
