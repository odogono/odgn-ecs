---
type: feat
scope: edl
---

Check included EDL files in every configured entry that uses them. Use `edl check --project game/edl.json shared.edl` to select a project explicitly, or `--no-config` to check the file alone. Add `--require-catalogue` and `--warnings-as-errors` for CI. Warn when a unique time default could collide at Build time and reject unknown catalogue fields.
