---
type: feat
scope: store
---

Implement a pure in-memory Store backend (`memoryBackend` in TypeScript, `OdgnEcs.Memory` in Elixir) and make a fresh private in-memory World the default when opening without a path or explicit backend. Explicit SQLite opens (including `:memory:` and file paths) continue to select SQLite, unavailable backends fail clearly without falling back to memory, and all shared store, EDL, and Step corpus suites now run against both memory and SQLite in both languages.
