---
type: feat
scope: edl
breaking: true
---

`edl fmt` verifies the syntax tree before writing, preserves LF or CRLF layout and accepts piped input. Replace directory arguments and implicit project selection with explicit file paths, for example `edl fmt world.edl shared/atoms.edl`. Use `edl fmt -` to write formatted stdin to stdout.
