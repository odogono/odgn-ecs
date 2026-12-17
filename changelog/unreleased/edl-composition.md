---
type: feat
scope: edl
breaking: true
---

Compose EDL without a World using `composeEDL` or `OdgnEdl.compose/2`. Inspect the origins of Component blocks and properties and pass the same result to Build or Migration.

Replace repeated Entity declarations with a single declaration and explicit `override name { ... }` blocks. Give each Atom and named Entity a distinct non-empty name, declare every base Atom and consolidate repeated Component blocks and property assignments. Fix paths through null or numeric steps into maps. Source checks now precede the already-built check and pending writes. Failed source validation spends no Entity IDs. TypeScript preserves blank lines and `#` inside quoted strings.
