# Changelog

## 0.1.0 (2026-12-14)

The first release of the libraries on their own, extracted from Hero World ([the plan](docs/plans/ecs-extraction.md)), all seven at one version:

| Library | From |
| --- | --- |
| `@odgn/ecs`, `@odgn/ecs-talk`, `@odgn/ecs-engine` | npm |
| `odgn_ecs`, `odgn_edl` | Hex |
| `odgn_ecs_talk`, `odgn_ecs_engine` | the `v0.1.0` tag, `impl/elixir/<app>` ([impl/elixir/README.md](impl/elixir/README.md)) |

- **NorthTalk:** pairs with `@northtalk/ts` 0.7.0 and `north_talk` at `5bae9a9938925d7609476726b4cc8b5acd33277e`, the commit that release was published from.
- **Storage format 1:** the unversioned layout in [spec/storage.md](spec/storage.md) ([ADR 0002](docs/adr/0002-the-storage-format-is-versioned-apart-from-the-packages.md)). Worlds written by Hero World's copies of these libraries open as they are. A World the TypeScript copy wrote stores every Reference optional, so open it with them declared optional.

Changed since Hero World's copies:

### Added

- **store:** Declare a required Reference in TypeScript with `s.entityId().required()`, as `odgn_ecs` does with `optional: false`. A plain `s.entityId()` stays optional. Before, TypeScript stored every Reference as optional, so Elixir refused to open its World when it declared the same column required.

### Fixed

- **edl:** A refused rename (`entity b was a` while the EDL still defines `a`) throws an `EDLError` with code `EDL_INVALID_RENAME`, and building a World already built throws one with code `EDL_ALREADY_BUILT`, matching Elixir's `:invalid_rename` and `:already_built`. Before, the rename threw a plain `Error`, and the second Build used the generic `EDL_ERROR`.
- **edl:** TypeScript resolves every Reference in a list or map that a path such as `$b.shape.x` leads to, as Elixir does. A path can no longer step into a Reference as if it were a map: `$b.shape.x.path`, where `x` is `$c`, is a missing property.
- **edl:** TypeScript reads only a bare `$name` as a Reference, as Elixir does. A quoted string that starts with `$`, such as `"$5 off"` or `"$name"`, is now text in every column, list and map. Before, TypeScript resolved it as a Reference, or failed when no entity had that name. `parseEDL` returns an `EDLReference` for each Reference, and `serializeEntity` quotes every string.
- **edl:** A TypeScript Build or Migration is all or nothing, as Elixir's is. If it fails, or is a dry run, the World is left as it was: no entities it made, no Definition names, saved values, Lineage or hash, and no `def` components. Before, a failed Build could leave empty entities behind, or count the World as built, and a value the store refused stayed pending, so the next Migration failed too. A dry run now makes the whole Migration, `prune` included, then rolls it back, so its plan or error is the real Migration's. Writes the World holds pending are now flushed before a Migration starts. An open Change Scope's writes stay pending, and proxies taken before the Migration keep working.
- **edl:** A Migration compares the value EDL last saved for a component with the World's as JSON values, not text. A World built in one language and migrated in the other no longer keeps a component whose float holds a whole number as if play had changed it: TypeScript saves `2`, Elixir `2.0`.
