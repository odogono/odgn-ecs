---
type: fix
scope: edl
---
A TypeScript Build or Migration is all or nothing, as Elixir's is. If it fails, or is a dry run, the World is left as it was: no entities it made, no Definition names, saved values, Lineage or hash, and no `def` components. Before, a failed Build could leave empty entities behind, or count the World as built, and a value the store refused stayed pending, so the next Migration failed too. Writes the World holds pending are now flushed before a Migration starts.
