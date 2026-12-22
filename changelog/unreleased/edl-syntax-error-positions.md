---
type: fix
scope: edl
---

Place Elixir EDL syntax errors at the source file (or `<input>` for unnamed text), the 1-based line and the 1-based Unicode code point column of the first character the parser cannot accept, or at the end of the input when the input ends too early, matching TypeScript.
