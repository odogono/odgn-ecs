---
type: fix
scope: edl
breaking: true
---

Align EDL Build, EDL Migration, and TypeScript's World API with the Store's rules for unknown and omitted properties. Unknown properties are refused with `unknown_property`, omitted properties take their declared default or `null`, explicit `null` bypasses defaults, and omitted or `null` required (`not null`) properties fail with `missing_value` (reported as `store` in EDL and rolled back). Elixir Migrations now return `{:error, %OdgnEdl.Error{kind: :ecs}}` and roll back on Store refusals instead of raising `MatchError`.

Migration note:

- **TypeScript World API & EDL:** callers can no longer pass unknown properties to `world.create`, `addComponent`/`addComponents`, entity/component proxies, or EDL blocks, and can no longer rely on omitted properties being filled with `""`, `0`, `false`, `[]`, or the current time. Omitted optional properties now store `null` unless a `.default()` / `default` is declared, and omitted or `null` required (`not null`) properties without defaults throw `StoreError('missing_value')` (or fail EDL Build/Migration with `store` and roll back). Explicit `null` bypasses declared defaults.
- **Existing TypeScript-built Worlds:** a World built before this fix may hold `""` or `0` in both the stored Component and `edl_value` where its EDL left a property out. On the next Migration:
  - for an **optional property**, the EDL now gives `null`; the Migration rewrites the property to `null` where play left it alone and keeps play's value where play changed it;
  - for a **`not null` property with no default**, the EDL omission now fails with `store` (`missing_value`) and rolls back; provide the value in the EDL or declare a default before migrating.
- **Elixir Migration:** callers that previously rescued `MatchError` on Store-refused values during `OdgnEdl.migrate/3` will now receive `{:error, %OdgnEdl.Error{kind: :ecs}}` with the savepoint rolled back.
