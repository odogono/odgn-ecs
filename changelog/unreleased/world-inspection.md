---
type: feat
scope: store
---

Hosts can now inspect Component Definitions, query Entity identities and read an Entity's Components, Definition name and Lineage through `@odgn/ecs/inspect` and `OdgnEcs.Inspect`. Reads leave the Store's Change set and pending TypeScript writes untouched.
