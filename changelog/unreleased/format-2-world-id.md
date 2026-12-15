---
type: feat
scope: store
---

Upgrade World files to storage format 2 (`PRAGMA user_version = 2`) in both TypeScript and Elixir, adding persistent World IDs (`worldId` / `OdgnEcs.world_id/1`) and coordinating the format 2 tables for World identity (`ecs_world_meta`), typed Host collections (`ecs_host_collections`, `ecs_host_items_string`, `ecs_host_items_int`) and Step receipts (`ecs_engine_receipts`). Existing format 1 files (marked or unmarked) upgrade atomically in place while preserving Host tables and generating distinct World IDs per independent upgrade.
