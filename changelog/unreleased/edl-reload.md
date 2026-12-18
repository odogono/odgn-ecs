---
type: feat
scope: edl
---

Apply approved EDL edits to a running World in TypeScript and Elixir. Reload preserves independent changes made in play and rejects stale previews. Hosts using custom adapters now need to expose a code revision through `reloadRevision` or `reload_revision/1` for Preflight to succeed.
