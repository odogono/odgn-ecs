# The storage format is versioned apart from the packages

A World file outlives the code that wrote it. Saves, server Worlds and backups are opened by later releases, and by other implementations. The layout [`spec/storage.md`](../../spec/storage.md) describes has no version today:

- `PRAGMA user_version` and `application_id` are 0 in every file;
- no table records a format.

So far each library has upgraded older files by recognising their shapes, such as a bare-array definition, a Reference without a foreign key, or Elixir's `talk_timer` entities. That works while every change is additive and every reader knows every older shape. It can't tell a file from a newer release, which an older reader would then change without knowing what it breaks.

## Decision

**The storage format has its own version, a positive integer, which moves only when the layout does.** Package versions follow the libraries' interfaces, and many releases share one format. The release notes name the format a release writes.

**Today's layout is format 1.** A file is format 1 when it:

- has no marker;
- holds `entities` and `ecs_components`.

An empty database is a new World. A file holding only one of the two tables is a format 1 World whose making was cut short, as older releases made them one at a time outside a transaction; opening it makes the other ([#23](https://github.com/odogono/odgn-ecs/issues/23)). That covers every World written before the marker exists, including those the pre-extraction libraries wrote and the baseline in [`spec/ecs-baseline`](../../spec/ecs-baseline).

**The marker will be `PRAGMA user_version`.** It sits in the file header, so a reader learns the format before it reads any table, and setting it costs no schema change. A file with a marker of 0 is unmarked, and is read as above. `application_id` may later name the file an ODGN World. It is not needed to tell formats apart.

**On open, an implementation compares the file's format with the newest one it knows:**

- **Its own:** it opens the file.
- **Older:** it upgrades the file in place, one format at a time.
  - Each step goes from N to N + 1, inside one transaction, and sets `user_version` to N + 1 as its last statement. A step that fails leaves the file at N.
  - A Host may ask whether an upgrade is needed, and back the file up first, before any step runs. This mirrors EDL's `:migration_needed`.
- **Newer:** it refuses to open the file, with an error that names both formats. It never writes to a file from a newer format.

**A format change is a shared behaviour change** ([ADR 0001](0001-shared-behaviour-changes-every-implementation-in-one-pr.md)). One PR brings the new format's rules in `spec/storage.md`, the upgrade step in every implementation, and a fixture of the older format in the corpus that every implementation must upgrade and then read.

**Writing the marker is a separate, reviewed change.** It is the first use of this decision. Until it lands, implementations write format 1 without a marker, and the in-place upgrades they already make remain format 1's tolerances.

## Consequences

- No file changes now. Every existing World, the baseline Worlds and the interchange corpus stay format 1.
- The first marked release must also open unmarked files, and it writes the marker the first time it opens one. An older release, which doesn't know the marker, can still open that file. The marker doesn't change the layout, so this is harmless until format 2.
- A release that writes format 2 can't be rolled back by older code. Its notes must say so, and a Host must back up before it upgrades.
- Upgrades made only by one implementation are each recorded with their format in [`spec/discrepancies.md`](../../spec/discrepancies.md). Today these are Elixir's `talk_timer` and `edl_definition_name` moves, which no TypeScript-written World needs.
