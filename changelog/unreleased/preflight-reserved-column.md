---
type: fix
scope: edl
---

Report reserved columns (`id`, `eid`) in `def` blocks as `invalid_definition` during TypeScript Preflight instead of throwing from SQL hashing, matching Elixir.
