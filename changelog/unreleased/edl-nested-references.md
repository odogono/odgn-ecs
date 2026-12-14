---
type: fix
scope: edl
---
TypeScript resolves every Reference in a list or map that a path such as `$b.shape.x` leads to, as Elixir does. A path can no longer step into a Reference as if it were a map: `$b.shape.x.path`, where `x` is `$c`, is a missing property.
