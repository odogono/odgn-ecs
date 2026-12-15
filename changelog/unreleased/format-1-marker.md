---
type: feat
scope: store
---

Mark World files as storage format 1 with `PRAGMA user_version`. Opening an unmarked World marks it, last in the transaction that opens it, so a failed open leaves the file unchanged. Opening a file from a newer format fails with `newer_format`, naming both formats, without writing to it. Read a file's format before opening it with `storageFormat(db)` from `@odgn/ecs/store`, or `OdgnEcs.storage_format/1`. A read-only connection leaves an unmarked file unmarked. On Bun, `createDatabase` now sets the journal mode (`walMode`) once a store opens over it, rather than straight away, so a file that is refused or fails to open keeps its own. Releases before this one still open marked format 1 files.
