---
type: feat
scope: store
breaking: true
---

Upgrade World files to storage format 2 (`PRAGMA user_version = 2`) in both TypeScript and Elixir, adding persistent World IDs (`worldId` / `OdgnEcs.world_id/1`) and coordinating the format 2 tables for World identity (`ecs_world_meta`), typed Host collections (`ecs_host_collections`, `ecs_host_items_string`, `ecs_host_items_int`) and Step receipts (`ecs_engine_receipts`). Existing format 1 files (marked or unmarked) upgrade atomically in place while preserving Host tables and generating distinct World IDs per independent upgrade.

Breaking change: a release that writes format 2 cannot be rolled back or opened by older releases that only read format 1 (they refuse format 2 files with `newer_format`). Hosts must back up format 1 World files before opening them for upgrade (use `storageFormat(db)` or `OdgnEcs.storage_format/1` to check for `status: older`).
