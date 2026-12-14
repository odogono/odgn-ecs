---
type: fix
scope: edl
---
TypeScript reads only a bare `$name` as a Reference, as Elixir does. A quoted string that starts with `$`, such as `"$5 off"` or `"$name"`, is now text in every column, list and map. Before, TypeScript resolved it as a Reference, or failed when no entity had that name. `parseEDL` returns an `EDLReference` for each Reference, and `serializeEntity` quotes every string.
