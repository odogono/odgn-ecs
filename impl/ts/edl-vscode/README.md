# EDL for VS Code and Cursor

Syntax highlighting and the bundled `edl lsp` language server for ODGN ECS Entity Definition Language (`.edl`) files.

The extension bundles its own language server (`dist/server.js`), so it runs inside VS Code or Cursor's extension host and needs neither Node on `PATH` nor a checkout of this repository.

## Features

- Syntax highlighting and bracket/comment editing for `.edl` files
- Live diagnostics across every `edl.json` entry point that reaches the open file, using unsaved editor buffers
- Unsaved edits to `edl.json` and the catalogues named by those projects, with configuration errors reported on the affected file
- Completion across projects, with shared suggestions first and entry-specific suggestions labelled
- Go to definition walking down Provenance history (`override` -> `entity` -> `atom` -> `def` column or `components.json` catalogue), plus bases, Override targets, `$` References and `include` paths
- Hover showing full Provenance (listing every entry point when effective values differ)
- Find-references, formatting (`edl fmt`) and document outline, with tolerant-parser fallback while files do not yet parse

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

## Check the installation

Open the repository’s `examples/edl` folder in Cursor or VS Code. In `world.edl`, put the cursor on `x` in the `north_gate` Override (`x: 6`). Run **Go to Definition** three times. Each jump should select the next contribution.

1. The Entity in `generated.edl` sets `x: 5`.
2. The `gate` Atom in `shared/atoms.edl` sets `x: 0`.
3. The `position` Component in `components.json` declares the `x` column.

With an EDL document open, temporarily break the JSON in `edl.json` or `components.json`. The Problems panel should report the error on that file before you save. Undo the edit to resume checks.

## Other editors

For Neovim, Helix, Emacs or any other LSP-capable editor, install `@odgn/edl-tools` and connect to `edl lsp`. See [`impl/ts/edl-tools/README.md`](../edl-tools/README.md#editor-integration-edl-lsp).
