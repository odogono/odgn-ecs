---
type: fix
scope: edl
---
A TypeScript Build or Migration is all or nothing, as Elixir's is. If it fails, or is a dry run, the World is left as it was: no entities it made, no Definition names, saved values, Lineage or hash, and no `def` components. Before, a failed Build could leave empty entities behind, or count the World as built, and a value the store refused stayed pending, so the next Migration failed too. A dry run now makes the whole Migration, `prune` included, then rolls it back, so its plan or error is the real Migration's. Writes the World holds pending are now flushed before a Migration starts. An open Change Scope's writes stay pending, and proxies taken before the Migration keep working.
