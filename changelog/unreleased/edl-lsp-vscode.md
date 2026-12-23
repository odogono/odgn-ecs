---
type: feat
scope: edl
---

Add the `edl lsp` stdio language server to `@odgn/edl-tools` and a bundled VS Code / Cursor `.vsix` extension (`impl/ts/edl-vscode`) attached to GitHub Releases.

- **`edl lsp`**: live multi-entry diagnostics using unsaved buffers (with merged diagnostics, entry names when only a subset are affected, and standalone-file hints), Provenance-walking go-to-definition (`override` -> `entity` -> `atom` -> `def` column or Component catalogue), multi-entry Hover, completion, find-references, formatting (`edl fmt`), and document outline, with tolerant-parser fallback on broken files.
- **VS Code / Cursor extension**: syntax highlighting and a self-contained bundled server (`dist/server.js`) packaged as a reproducible `.vsix`, verified during release rehearsal and attached to GitHub Releases.
