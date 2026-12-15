---
type: feat
scope: store
breaking: true
---

Move SQLite drivers, raw SQL APIs, connection access, and SQLite file helpers out of `@odgn/ecs` and `odgn_ecs` into optional `@odgn/ecs-sqlite` and `odgn_ecs_sqlite` packages, leaving the core libraries dependency-free for in-memory Worlds across Bun, Node.js, browsers, Web Workers, and Elixir. In TypeScript, `s.uuid()` column defaults now generate UUIDv4 values via `crypto.randomUUID()` instead of Bun-only UUIDv7 (`Bun.randomUUIDv7()`).
