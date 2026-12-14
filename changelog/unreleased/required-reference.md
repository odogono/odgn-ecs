---
type: feat
scope: store
---
Declare a required Reference in TypeScript with `s.entityId().required()`, as `odgn_ecs` does with `optional: false`. A plain `s.entityId()` stays optional. Before, TypeScript stored every Reference as optional, so Elixir refused to open its World when it declared the same column required.
