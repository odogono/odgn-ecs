---
type: fix
scope: store
---

Query `where` conditions never match a value of another kind, on every backend: `1`, `true` and `"1"` are unequal and have no order. SQLite no longer matches `true` against `1` or `"1"` against `1`, and memory and Mnesia no longer order values of different kinds. Conditions on `json` and `array` properties compare contents, whatever the key order, and a `case_insensitive` `json` property ignores the case of a string it holds.
