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

| Exit status | Meaning                                                                                                                                                                  |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `0`         | Success, including warnings under the default policy or a completed plain `compare`                                                                                      |
| `1`         | `check` found errors or warnings treated as errors, `compare --check` found differences, `fmt --check` found unformatted files, or `fmt` refused invalid or unsafe input |
| `2`         | Bad usage, unreadable file, invalid `edl.json` / catalogue, or invalid `compare` input                                                                                   |

## `edl compare`

```sh
edl compare [options] <left> <right>
```

Compare the effective values of two Compositions after inheritance, Overrides and References. Each file uses its nearest `edl.json`. A directory selects the single entry in its own `edl.json`.

```sh
edl compare generated.edl world.edl
edl compare --left-project old/edl.json --right-project new/edl.json shared/base.edl shared/base.edl
edl compare --check --include-catalogue --include-provenance --json old/ new/
```

### What changes

- Named Entities match by Definition name. If `north_gate was gate` replaces `gate`, References to that Entity retain their identity even in lists and maps. Quoted strings compare as text. Ambiguous rename claims exit 2 and identify the competing declarations.
- Atoms (including unused ones) and EDL Component Definitions match by name. Anonymous Entities compare by value and multiplicity, ignoring order. An empty Component still counts as present.
- Omitted properties differ from explicit values, including `null`. Store defaults remain unapplied. Script paths resolve against the supplying file and compare relative to each project directory, falling back to the entry directory.
- Each changed property appears once per Entity. A list or map can have several changed elements. Follow each element's References to see the supplying declaration, earlier contributions and any Overrides that kept other Entities unchanged.
- Lineage has its own section. The Provenance section shows changes in origin even when values agree, such as moving an assignment into an Override or another project-relative file. The two entry files have the same role even if their filenames differ. Included files retain their project-relative paths. Line and column movement alone is ignored.
- When both projects supply Component catalogues, a separate section compares their normalised Component Definitions. A changed Host default can affect a Build even when the EDL agrees. Conflicts with play still require [Preflight](../../../spec/edl.md#preflight) against the live World.

### Options and CI

Plain `compare` exits 0 on valid inputs. With `--check`, differences in Entities, Atoms, EDL Component Definitions or Lineage exit 1. Two independent options extend that policy.

- `--include-provenance` counts changes of origin alone.
- `--include-catalogue` counts changes to Component catalogues and requires one on each side. A missing side exits 2. Without this flag the command still compares the EDL if either Component catalogue is absent.

Use `--left-project <path>` or `--right-project <path>` to select an explicit `edl.json` for a file outside its project. Paths are relative to the working directory. The other side still discovers its own configuration. Use `--no-config` with two file paths to disable discovery on both sides. `--root <name>=<dir>` overrides an include root on both sides. `--left-root` and `--right-root` take precedence on their respective sides.

### JSON output

`--json` prints one version 1 object. `hasDifferences` reflects what would fail `--check` with the selected options. `provenance` and, when both Component catalogues are available, `catalogue` list changes regardless of whether they count.

Each property change has `before` and `after` states. `present: false` means omission. A direct Reference has `reference: true`. For nested values, `referencePaths` lists the paths to References relative to the value, or to `components` on a snapshot. For example, `[$gate, "$gate"]` has `value: ["$gate", "$gate"]` and `referencePaths: [["0"]]`. Changed collection elements appear in `elements` with their own paths and origins. When a supplier changes without changing the value, `provenance` identifies the affected element with `path` and the Reference chain with `via`. Use `entities.changed` to count properties and `entities.groups` to see their contributing declarations.

## `edl fmt`

**Formatting can require a Migration.** Changing source text changes the EDL hash. A World built from the previous text reports `isEDLChanged` and needs a Migration even when all effective values stay the same.

```sh
edl fmt world.edl shared/atoms.edl
edl fmt --check world.edl shared/atoms.edl
edl fmt - < world.edl > formatted.edl
```

Only explicitly named files are formatted in place. List individual files instead of passing a directory or relying on `edl.json`. The formatter never follows includes. For pipelines, pass `-` as the only input. Omitting the input exits `2`, even with redirected stdin. Formatted text goes to stdout and diagnostics go to stderr.

`--check` leaves files untouched and exits `1` if formatting would change the input. It prints the paths of unformatted files. With stdin it leaves stdout empty.

The core parser checks the original and the proposed output without resolving references. Their syntax trees must agree apart from source locations. This works for standalone Overrides, too. On a syntax error or failed verification, the formatter reports `syntax` or `format_mismatch`, leaves that file untouched, continues with the remaining files and exits `1`. Usage errors, invalid UTF-8 and I/O errors exit `2`.

### Layout rules

- Indent by two spaces, with one property per line in expanded blocks.
- Keep a block on one line if the author wrote it on one line and the line (including any trailing separator or comment) fits in 100 columns.
- Put commas between list items and none between map pairs.
- Reduce runs of blank lines to one.
- Keep comments, declaration and property order, and the original spelling of strings and numbers. Leave the inside of strings alone, including line breaks.
- Use the first line ending outside strings (LF or CRLF) for layout. Default to LF when there is none.

## Editor integration (`edl lsp`)

```sh
edl lsp [--stdio]
```

Runs the EDL Language Server over stdio for any LSP-capable editor. It follows additions and removals of workspace folders and selects the first supported position encoding the client offers (UTF-8, UTF-16 or UTF-32). The default is UTF-16.

### Capabilities

- **Entry points & unsaved buffers:** composes every `edl.json` entry point that includes the open file, reading unsaved editor buffers in place of files on disk. Identical diagnostics across entry points are merged; diagnostics that only occur in some entries name the affected entries. A file reached by no configured entry point is checked as its own entry with a hint diagnostic.
- **Project files** – The VS Code and Cursor extension sends unsaved edits to `edl.json` and configured catalogues, including files already open when EDL activates. Other clients can send the usual LSP open, change and close notifications for these files. Errors appear on the affected project file. Checks that depend on an invalid configuration resume when you fix it.
- **Recovery and completion** – A syntax error suspends semantic diagnostics for the affected entry. Other entries continue checking. Suggestions common to all entries come first, followed by suggestions labelled with the entries where they apply.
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

### Comparing entry points and Compositions

`compareEntries(left, right, options)` takes two `CompareSideInput` objects. Give each side a `path` or inline `text`. Supply `path` alongside `text` to anchor relative includes. Each side accepts its own `roots`, `readFile`, `projectDir` and `catalogue`. The library caller supplies project settings directly. The CLI discovers `edl.json` and loads the Component catalogues.

```ts
import { parseCatalogue } from '@odgn/ecs/store';
import { compareEntries } from '@odgn/edl-tools';

const result = compareEntries(
  {
    path: '/old/world.edl',
    projectDir: '/old',
    catalogue: parseCatalogue(oldJson).components
  },
  {
    path: '/new/main.edl',
    projectDir: '/new',
    catalogue: parseCatalogue(newJson).components
  },
  { includeCatalogue: true, includeProvenance: true }
);
```

For existing Compositions, `compareCompositions(left, right, options)` takes `leftDir` and `rightDir` for the project directories, `leftCatalogue` and `rightCatalogue` for the parsed Component Definition arrays, and optional `left` and `right` display labels. Project directories default to the entry files' directories.

Both functions return a `CompareResult`. The options `includeCatalogue` and `includeProvenance` control which changes count toward `hasDifferences`. Enabling `includeCatalogue` requires both Component catalogues. Set `cwd` to format ambiguous rename locations relative to the caller's working directory.
