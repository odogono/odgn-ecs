---
type: feat
scope: store
breaking: true
---

Implement a pure in-memory Store backend (`memoryBackend` in TypeScript, `OdgnEcs.Memory` in Elixir) and make a fresh private in-memory World the default when opening without a path or explicit backend. Explicit SQLite opens (including `:memory:` and file paths) continue to select SQLite, unavailable backends fail clearly without falling back to memory, and all shared store, EDL, and Step corpus suites now run against both memory and SQLite in both languages.

Breaking change: `createWorld(defs)` and `openStore()` with no path or SQLite options now open an in-memory World instead of SQLite `:memory:`. Callers that access `world.db`, `store.db`, raw SQL `where` strings, or component `statements` must pass `{ path: ':memory:' }` (or another explicit SQLite option) when opening the World.
