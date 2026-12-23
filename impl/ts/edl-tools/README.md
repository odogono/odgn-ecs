# `@odgn/edl-tools`

Command-line tools and language server for checking, comparing, formatting and navigating EDL files before a World starts, written once in TypeScript for both TypeScript and Elixir projects ([ADR 0015](../../../docs/adr/0015-write-edl-authoring-tools-once-in-typescript.md)).

Runs on Node.js or Bun with no TypeScript project required.

## Install

```sh
npm install --save-dev @odgn/edl-tools
# or run without installing locally
npx @odgn/edl-tools check world.edl
npx @odgn/edl-tools fmt --check world.edl
```

## Configuration (`edl.json`)

`edl check` walks up from the file being checked (or the current directory when no file is given) to find the nearest `edl.json`. All paths in `edl.json` resolve relative to the directory containing `edl.json`:

```json
{
  "entries": ["world.edl"],
  "roots": {
    "shared": "../shared/edl"
  },
  "catalogue": "components.json"
}
```

Command-line flags override the corresponding fields:

- A directory selects all entries in its `edl.json`. A file selects the entries that reach it through includes, including the file itself if it is an entry.
- `--catalogue <path>` overrides `catalogue` (resolved relative to the current directory).
- `--root <name>=<dir>` overrides or adds a named include root (repeatable; resolved relative to the current directory).
- `-c`, `--config` and `--project` take the path to an `edl.json` file relative to the working directory. Use `--no-config` to check files independently of any project.

Without a config, the named file is checked as its own entry point.

## `edl check`

```sh
edl check [options] [files...]
```

Checks one or more EDL entry points without opening a World or running Host code.

With no arguments, check every entry in the nearest project. To check a shared Override in the context of its consumers, pass its path. If it sits outside the project directory, select the project explicitly.

```sh
edl check --project game/edl.json shared/overrides.edl
edl check --require-catalogue --warnings-as-errors --json
```

An entry selected by several arguments runs once. If traversal confirms that no configured entry reaches a file, the checker prints a hint to stderr and checks the file as its own entry using the project roots and catalogue. If no consumer is known because traversal was incomplete, the checker names the blocking entries and reports their errors. A syntax or include error exits 1. An unreadable entry exits 2. Use `--no-config` to check the file independently. A syntax error stops traversal through that file. Other includes in a successfully parsed parent still get checked.

For CI, `--require-catalogue` exits 2 if a selected project lacks a catalogue. An invalid catalogue, including an unknown field, always exits 2. `--warnings-as-errors` exits 1 on warnings and sets JSON `ok` to `false` while retaining each diagnostic's original severity. The two flags work independently.

### Errors vs. warnings

- **Errors** mean a Build of the entry point into an empty World with those definitions would fail, and exit with status `1`.
  - Parse errors (`syntax`) and include errors (`include`): when any reachable file fails to parse or cannot be included, `edl check` reports the core parser's first error in each reachable file and gives no semantic diagnostics for that entry point until they are fixed.
  - Composition errors: `duplicate_definition`, `duplicate_name`, `empty_name`, `missing_target`, `override_conflict`, `duplicate_component`, `duplicate_property`, `unknown_atom`, `invalid_extend`, `circular`, `unknown_reference`, `missing_component`, `missing_property`, `invalid_rename`.
  - Schema and Store errors: reuses the Store's diagnostic kinds (`reserved_column`, `incompatible_change`, `unknown_component`, `unknown_property`, `missing_value`, `invalid_value`), and shares Preflight's more specific names (`invalid_definition` instead of `invalid_component` for invalid `def` blocks, `unique_conflict` instead of `constraint` for unique-value clashes, and `unknown_reference` instead of `constraint` for out-of-range raw `eid` integers) so authors can tell those causes apart directly.
- **Warnings** mark likely mistakes or possible runtime failures. They leave the exit status at `0` by default.
  - `clock_dependent_unique` means a unique time default could collide with another omitted default or an explicit value. The Store reads the clock at each write, so two dates can differ even within one Build.
  - `compatible_schema_change`: a `def` block compatibly redefines a Component from the catalogue (the `def` takes effect for subsequent checks).
  - `raw_eid_reference`: a raw integer in an `eid` property whose value falls in the Build's allocated ID range; use a `$name` Reference instead.
  - `duplicate_map_key`: a map literal (`{ ... }`) repeats a key.
  - `invalid_default`: a `def` column declares an invalid default that no Entity currently triggers.
  - Unused Atom mistakes: schema, value or Reference problems inside an Atom no Entity extends.
  - `unchecked_component`: when no catalogue is given, a Component that no `def` declares cannot be schema-checked and is skipped.

### Output and exit codes

Default output prints `file:line:column` lines with severity, diagnostic kind, message and any related locations.

`--json` prints a single JSON object:

```json
{
  "version": 1,
  "ok": true,
  "entries": ["/abs/path/to/world.edl"],
  "diagnostics": []
}
```

Each entry in `diagnostics` uses the standard EDL diagnostic shape (`source`, `line`, `column`, `kind`, `message`, `related`, and optional `name`, `path`, `entry`) plus `severity` (`"error"` or `"warning"`). A missing `entry` means the diagnostic applies to every checked entry. When only some entries are affected, JSON names each one in a separate record. Text output groups them on one line, for example `(via a.edl, b.edl)`.

| Exit status | Meaning                                                                                                                                                    |
| ----------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `0`         | Success, including warnings under the default policy or a completed plain `compare`                                                                        |
| `1`         | `check` found errors or warnings treated as errors, `compare --check` found differences, `fmt --check` found unformatted files, or `fmt` hit syntax errors |
| `2`         | Bad usage, unreadable file, invalid `edl.json` / catalogue, or invalid `compare` input                                                                     |

## `edl compare`

```sh
edl compare [options] <left> <right>
```

Compares two EDL entry points (each resolving its own nearest `edl.json` for include `roots`, or pass a directory with a single-entry `edl.json`) and reports a **Comparison** of effective values after Atom inheritance, Overrides and References. Host `catalogue` files are not compared because Comparison covers EDL Compositions only and does not apply Store defaults.

- **Named Entities** match by Definition name. When an Entity declares `was <old>`, it matches `<old>` on the left if `<old>` is gone from the right.
- **Atoms** and **Component Definitions (`def`)** match by name and appear in their own sections.
- **Anonymous Entities** are compared as a multiset, ignoring declaration order and line positions.
- **Defaults** are not applied, so an omitted property differs from one set explicitly (including explicit `null` or a value equal to a column's default).
- **Lineage** changes are listed separately; moving a value into an Atom without changing any effective Entity value reports no Entity value changes.
- **Grouping & attribution:** effective Entity changes are grouped by the winning declaration on each side (following path References to the declaration that supplied the target's value), showing earlier contributions and any Entities that inherited from the same Atom but stayed unchanged because of an Override or later declaration.
- Moving a declaration to another line or file without changing effective values is not a difference.

Options:

- `--check`: exit `1` when differences are found (`0` when identical). Plain `edl compare` exits `0` even when differences are found.
- `--json`: print one versioned JSON object (`version: 1`) listing every changed, added, removed and renamed Entity in full, alongside groups, Atoms, Component Definitions, Lineage and anonymous Entities.
- `--no-config`: ignore `edl.json` on both sides.
- `--root <name>=<dir>`, `--left-root <name>=<dir>`, `--right-root <name>=<dir>`: override named include roots.

Comparison checks EDL sources only; detecting conflicts with play requires [Preflight](../../../spec/edl.md#preflight) against the live World.

## `edl fmt`

```sh
edl fmt [options] [files...]
```

Formats EDL files in place using a single canonical layout (no layout options). Passing a directory formats every `.edl` file inside it recursively; passing no files formats the `entries` from the nearest `edl.json`.

### Options

- `--check`: check whether files are already formatted without writing; prints unformatted paths and exits `1` if any file would change.
- `-c, --config <path>`: use a specific `edl.json` configuration file when no files are given.
- `--no-config`: ignore `edl.json`.

### Layout rules

- Indent by two spaces, with one property per line in expanded blocks.
- Keep a block on one line if the author wrote it on one line and the line (including any trailing separator or comment) fits in 100 columns.
- Put commas between list items and none between map pairs.
- Reduce runs of blank lines to one.
- Keep comments, declaration and property order, and the original spelling of strings and numbers. Leave the inside of strings alone, including line breaks.
- Leave files with syntax errors untouched and exit `1` with the core parser's `syntax` diagnostic.

### EDL hash and Migrations

Formatting changes the EDL text and therefore changes the EDL hash recorded in a World. A World built from the unformatted text will report `isEDLChanged` and need a Migration, which changes nothing because Composition is unchanged.

## Editor integration (`edl lsp`)

```sh
edl lsp [--stdio]
```

Runs the EDL Language Server over stdio for any LSP-capable editor.

### Capabilities

- **Entry points & unsaved buffers:** composes every `edl.json` entry point that includes the open file, reading unsaved editor buffers in place of files on disk. Identical diagnostics across entry points are merged; diagnostics that only occur in some entries name the affected entries. A file reached by no configured entry point is checked as its own entry with a hint diagnostic.
- **Go to definition:** a property jumps to the contribution it directly replaces, so repeated jumps walk down an Entity's Override/declaration/base chain and each Atom's own base chain (Hover lists the complete Provenance including sibling bases when an Entity mixes several Atoms). The lowest contribution jumps to the `def` column or the Component catalogue (`components.json`). Bases, Override targets, `$` References (segment-aware for `$entity`, `$entity.comp`, `$entity.comp.prop`) and `include` paths jump to what they name.
- **Hover:** shows a property's schema and whole Provenance; if its effective value differs across entry points, lists each entry. Also shows schema, Lineage and target info for Components, `def` blocks, Atoms, Entities and References.
- **Also included:** completion, find-references, formatting (`edl fmt`) and document outline (`documentSymbol`). Completion, outline and navigation use `parseTolerant` and keep working while a file does not parse.
- **Left out:** rename and quick fixes (renaming a Definition name can require a `was` clause for existing Worlds).

### VS Code and Cursor

Install the self-contained `.vsix` extension (syntax highlighting + bundled server, needing neither Node on `PATH` nor a checkout) from [GitHub Releases](https://github.com/odogono/odgn-ecs/releases):

```sh
code --install-extension edl-vscode-<version>.vsix
# or in Cursor:
cursor --install-extension edl-vscode-<version>.vsix
```

See [`impl/ts/edl-vscode/README.md`](../edl-vscode/README.md) for building the `.vsix` locally.

### Other editors

Install `@odgn/edl-tools` globally (`npm install -g @odgn/edl-tools`) or in your project (`npx edl lsp --stdio`), then point your editor's LSP client at `edl lsp --stdio`:

**Neovim** (`vim.lsp.config`, Neovim 0.11+):

```lua
vim.filetype.add({ extension = { edl = 'edl' } })
vim.lsp.config('edl', {
  cmd = { 'edl', 'lsp', '--stdio' },
  filetypes = { 'edl' },
  root_markers = { 'edl.json', '.git' },
})
vim.lsp.enable('edl')
```

**Helix** (`~/.config/helix/languages.toml`):

```toml
[language-server.edl-lsp]
command = "edl"
args = ["lsp", "--stdio"]

[[language]]
name = "edl"
scope = "source.edl"
file-types = ["edl"]
comment-token = "#"
roots = ["edl.json", ".git"]
language-servers = ["edl-lsp"]
```

**Emacs** (`eglot`):

```elisp
(with-eval-after-load 'eglot
  (add-to-list 'eglot-server-programs '((edl-mode) . ("edl" "lsp" "--stdio"))))
```

## Programmatic API

`@odgn/edl-tools` also exports `formatEDL`, `parseTolerant`, `createLspServer` and `startLspServer` alongside `checkEntry`, `checkFiles`, `compareCompositions` and `compareEntries`. `parseTolerant` preserves the whole source text, all comments, and exact ranges (0-based offsets, 1-based lines, and 1-based Unicode code point columns), recovering a tree even for incomplete or broken EDL.
