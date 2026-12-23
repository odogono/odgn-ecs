# EDL for VS Code and Cursor

Syntax highlighting and the bundled `edl lsp` language server for ODGN ECS Entity Definition Language (`.edl`) files.

The extension bundles its own language server (`dist/server.js`), so it runs inside VS Code or Cursor's extension host and needs neither Node on `PATH` nor a checkout of this repository.

## Features

- Syntax highlighting and bracket/comment editing for `.edl` files
- Live diagnostics across every `edl.json` entry point that reaches the open file, using unsaved editor buffers
- Go to definition walking down Provenance history (`override` -> `entity` -> `atom` -> `def` column or `components.json` catalogue), plus bases, Override targets, `$` References and `include` paths
- Hover showing full Provenance (listing every entry point when effective values differ)
- Completion, find-references, formatting (`edl fmt`) and document outline, with tolerant-parser fallback while files do not yet parse

## Installing the `.vsix`

Download `edl-vscode-<version>.vsix` from the [GitHub Releases](https://github.com/odogono/odgn-ecs/releases) page, or build it from this repository with:

```bash
bun run pack:vsix
```

Install it in VS Code:

```bash
code --install-extension edl-vscode-<version>.vsix
```

Or in Cursor:

```bash
cursor --install-extension edl-vscode-<version>.vsix
```

You can also install from the UI via **Extensions -> ... -> Install from VSIX...**.

## Other editors

For Neovim, Helix, Emacs or any other LSP-capable editor, install `@odgn/edl-tools` and connect to `edl lsp`. See [`impl/ts/edl-tools/README.md`](../edl-tools/README.md#editor-integration-edl-lsp).
