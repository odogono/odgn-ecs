# `@odgn/edl-tools`

Command-line tools for checking EDL files before a World starts, written once in TypeScript for both TypeScript and Elixir projects ([ADR 0015](../../../docs/adr/0015-write-edl-authoring-tools-once-in-typescript.md)).

Runs on Node.js or Bun with no TypeScript project required.

## Install

```sh
npm install --save-dev @odgn/edl-tools
# or run without installing locally
npx @odgn/edl-tools check world.edl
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

- Positional file arguments override `entries` (passing a directory uses its `edl.json`).
- `--catalogue <path>` overrides `catalogue` (resolved relative to the current directory).
- `--root <name>=<dir>` overrides or adds a named include root (repeatable; resolved relative to the current directory).
- `-c, --config <path>` uses an explicit config file; `--no-config` ignores `edl.json`.

Without a config, the named file is checked as its own entry point.

## `edl check`

```sh
edl check [options] [files...]
```

Checks one or more EDL entry points without opening a World or running Host code.

### Errors vs. warnings

- **Errors** mean a Build of the entry point into an empty World with those definitions would fail, and exit with status `1`.
  - Parse errors (`syntax`) and include errors (`include`): when any reachable file fails to parse or cannot be included, `edl check` reports the core parser's first error in each reachable file and gives no semantic diagnostics for that entry point until they are fixed.
  - Composition errors: `duplicate_definition`, `duplicate_name`, `empty_name`, `missing_target`, `override_conflict`, `duplicate_component`, `duplicate_property`, `unknown_atom`, `invalid_extend`, `circular`, `unknown_reference`, `missing_component`, `missing_property`, `invalid_rename`.
  - Schema and Store errors: reuses the Store's diagnostic kinds (`reserved_column`, `incompatible_change`, `unknown_component`, `unknown_property`, `missing_value`, `invalid_value`), and shares Preflight's more specific names (`invalid_definition` instead of `invalid_component` for invalid `def` blocks, `unique_conflict` instead of `constraint` for unique-value clashes, and `unknown_reference` instead of `constraint` for out-of-range raw `eid` integers) so authors can tell those causes apart directly.
- **Warnings** mark likely mistakes that a Build accepts, and leave the exit status at `0`:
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

Each entry in `diagnostics` uses the standard EDL diagnostic shape (`source`, `line`, `column`, `kind`, `message`, `related`, and optional `name`, `path`, `entry`) plus `severity` (`"error"` or `"warning"`).

| Exit status | Meaning                                                             |
| ----------- | ------------------------------------------------------------------- |
| `0`         | Success (no errors; warnings may be present)                        |
| `1`         | `check` found errors                                                |
| `2`         | Bad usage, unreadable entry file, or invalid `edl.json` / catalogue |
