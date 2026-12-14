---
type: fix
scope: edl
---
A refused rename (`entity b was a` while the EDL still defines `a`) throws an `EDLError` with code `EDL_INVALID_RENAME`, and building a World already built throws one with code `EDL_ALREADY_BUILT`, matching Elixir's `:invalid_rename` and `:already_built`. Before, the rename threw a plain `Error`, and the second Build used the generic `EDL_ERROR`.
