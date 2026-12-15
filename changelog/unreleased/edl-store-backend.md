---
type: feat
scope: edl
---

Move EDL history (Lineage, Script owners, deleted Definition names, saved EDL values and the EDL hash) behind the experimental Store backend contract (`StoreBackend.edl` in TypeScript and `edl_*` callbacks on `OdgnEcs.Store` in Elixir), passing structured ECS values across the contract while keeping `edl_definition` as an ordinary Component and preserving format 1 SQLite files.

- Remember deleted Definition names independently of live entities, so reusing a deleted entity's ID never lets a Migration claim or update an unrelated entity.
- Clear stale entity Lineage, Script ownership and saved EDL values on ID reuse, and exclude deleted entities from live lookups.
- Support renaming (`entity b was a`) and pruning deleted Definition names safely, rechecking live ownership before each `prune` callback.
- Fail a bare `$name` Reference to a deleted entity with `unknown_reference`, while still resolving `$name.component.property` paths from the EDL source.
- List Script owners in deterministic EDL declaration order (current atoms, then current entities, then surviving unmentioned entity owners in their previous relative order) in both languages.
