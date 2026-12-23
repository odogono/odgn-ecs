# EDL authoring tools

[Issue #116](https://github.com/odogono/odgn-ecs/issues/116) gives authors a command line and an editor integration that check, compare, format and navigate EDL before a World starts. It ships as six PRs. Keep the issue open until all six ship.

| Stage                                  | Depends on | Implementation                                                 | Current rules                                                                                                               |
| -------------------------------------- | ---------- | -------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| 1. Strict `def` blocks                 | None       | Merged [#144](https://github.com/odogono/odgn-ecs/pull/144)    | [Composition](../../spec/edl.md#composition) and [Validation and diagnostics](../../spec/edl.md#validation-and-diagnostics) |
| 2. Component catalogue                 | None       | Merged [#146](https://github.com/odogono/odgn-ecs/pull/146)    | [Component catalogue](../../spec/store.md#component-catalogue)                                                              |
| 3. `edl check`                         | 2          | Merged [#147](https://github.com/odogono/odgn-ecs/pull/147)    | [`impl/ts/edl-tools/README.md`](../../impl/ts/edl-tools/README.md)                                                          |
| 4. `edl compare`                       | 3          | Merged [#148](https://github.com/odogono/odgn-ecs/pull/148)    | [`impl/ts/edl-tools/README.md`](../../impl/ts/edl-tools/README.md)                                                          |
| 5. `edl fmt`                           | 1, 3       | Merged [#149](https://github.com/odogono/odgn-ecs/pull/149)    | [`impl/ts/edl-tools/README.md`](../../impl/ts/edl-tools/README.md)                                                          |
| 6. `edl lsp` and the VS Code extension | 4, 5       | In review [#150](https://github.com/odogono/odgn-ecs/pull/150) | [`impl/ts/edl-tools/README.md`](../../impl/ts/edl-tools/README.md)                                                          |

Stages 1 and 2 change shared behaviour, so each lands its spec rule, corpus cases and both implementations together under [ADR 0001](../adr/0001-shared-behaviour-changes-every-implementation-in-one-pr.md). The README named for stages 3 to 6 arrives with stage 3, so link it then. Those stages are written once, in TypeScript, under [ADR 0015](../adr/0015-write-edl-authoring-tools-once-in-typescript.md).

The first five stages are useful without the sixth. If the editor work runs late, [0.6](https://github.com/odogono/odgn-ecs/issues/112) can ship without it.

## Packages

- **`@odgn/edl-tools`** in `impl/ts/edl-tools` provides the `edl` command. It is published to npm with the other packages and runs on Node or Bun. An Elixir author needs Node but no TypeScript project. `@odgn/ecs` gains no dependencies.
- **The VS Code extension** in `impl/ts/edl-vscode` is a private package.

Neither needs NorthTalk or a running World. Script checks belong to [#115](https://github.com/odogono/odgn-ecs/issues/115).

## 1. Strict `def` blocks

Report `syntax` at the first token the column grammar doesn't recognise, including a second column on the same line. `def p { x: int }` stays valid. An unquoted `default` runs to the end of the line, so allowing several columns on one line would be ambiguous.

Report `duplicate_definition` when two `def` blocks in the composed files share a name. Today the later one can drop the earlier one's columns. This is a new diagnostic kind, so add it to `spec/edl.md`, the corpus and both implementations.

## 2. Component catalogue

Hosts usually declare Components in code, where EDL tools can't see them. A [Component catalogue](../../GLOSSARY.md) is a JSON file that lists them.

- Use the Component Definition shape the corpus already uses, with a `version` field around it. Include every column option, `play_state` and `buildable`.
- Add an export function in each language. The same definitions must give the same bytes in both, so a Host can compare text.
- Show Hosts how to commit the file and check it against a fresh export in their own tests. The tools never run Host code, so they can't detect a stale catalogue.

[#115](https://github.com/odogono/odgn-ecs/issues/115) can read the same file.

## 3. `edl check`

### Configuration

Find `edl.json` by walking up from the file being checked. Its paths are relative to itself, and command-line flags override each field:

```json
{
  "entries": ["world.edl"],
  "roots": { "shared": "../shared/edl" },
  "catalogue": "components.json"
}
```

Without a config, treat the named file as the entry point.

### Errors and warnings

An **error** means that a Build of the entry point into an empty World would fail. A **warning** marks a likely mistake that a Build accepts. Warnings leave the exit status alone.

- Extract the parts of Preflight's schema checks that need no World from `reload/validate.ts` and use them in both places. Reuse the Store's kinds, such as `unknown_property`, `invalid_value` and `missing_value`. Use Provenance to point to the declaration that supplied the value.
- Treat the catalogue as already defined, then apply `def` blocks over it as a Build does. An incompatible change is an error. A compatible change uses the `def` and gives a warning.
- Two Entities with the same value in a unique property give an error.
- A raw number in an `eid` property gives a warning that suggests a `$name` Reference, because the number depends on allocation order. If the Build would also refuse it, report the error instead.
- A schema or value mistake in an unused Atom gives a warning, as does a map that repeats a key. An inheritance mistake such as a missing base is still an error, because [Composition validates every declaration](../../spec/edl.md#validation-and-diagnostics).
- Without a catalogue, a Component that no `def` declares can't be checked. Skip its schema checks and say so.
- When files don't parse, report the core parser's first error in each reachable file. Give no semantic diagnostics for that entry point until they are fixed.

Test the error rule directly: for a set of valid and invalid sources, `edl check` with a catalogue reports an error exactly when a Build into an empty World with those definitions fails.

### Output

Print `file:line:column` with the message for people. `--json` prints one object with a `version` field and the existing diagnostic shape plus a severity.

| Exit status | Meaning                                                                                            |
| ----------- | -------------------------------------------------------------------------------------------------- |
| 0           | Success                                                                                            |
| 1           | `check` found errors, `fmt --check` found unformatted files or `compare --check` found differences |
| 2           | The command couldn't run: bad usage, an unreadable entry file or invalid input to `compare`        |

Start `examples/edl` in this stage, with a generated file, authored Overrides, a catalogue and an `edl.json`. CI runs `edl check` on it. Extend the package check to install the packed tarball and run `edl` on Node.

## 4. `edl compare`

Take two entry point paths, each with its own `edl.json`, and report a [Comparison](../../GLOSSARY.md) of effective values after inheritance, Overrides and References.

- **Named Entities** match by Definition name. Follow `was` when the old name exists on the left and is gone from the right.
- **Atoms and Component Definitions** match by name and have their own sections.
- **Anonymous Entities** have no identity. Report which ones were added or removed, ignoring order.
- **Defaults** aren't applied, so an omitted property differs from one set explicitly.
- **Lineage** changes are listed separately. Moving a value into an Atom without changing any result reports no value changes.

Group effective changes by the winning declaration on each side. If a value came through a Reference, use the declaration that supplied the target's value. Show earlier contributions too:

```
position.x  0 → 5    atom gate, world.edl:3:21 (was world.edl:3:21)
  12 Entities: gate_1, gate_2, …
  unchanged: gate_42, Override at main.edl:9:23
```

A declaration that only moved to another line is not a difference. `--json` lists every Entity in full. The output says that conflicts with play need [Preflight](../../spec/edl.md#preflight) against the live World.

Plain `compare` exits 0 when it finds differences. Comparing git revisions is out of scope.

## 5. `edl fmt`

Add the tolerant parser in this stage. It keeps the whole source text, with comments and exact ranges, and returns a tree even for broken input. Run it over every EDL source in the corpus and require it to agree with the core parser on each valid one.

There is one layout and no options:

- Indent by two spaces, with one property per line in expanded blocks.
- Keep a block on one line if the author wrote it that way and it fits in 100 columns.
- Put commas between list items and none between map pairs.
- Reduce runs of blank lines to one.
- Keep comments, declaration and property order, and the original spelling of strings and numbers. Leave the inside of strings alone, including line breaks.

Leave a file with syntax errors untouched. `--check` writes nothing.

Test that formatting twice gives the same text as formatting once, and that the Composition is unchanged apart from its hash and locations. Include comments in every position the grammar allows, quoted text and multiline strings.

Formatting changes the EDL hash, so a World built from the old text needs a Migration, which changes nothing. Document this. Hashing composed meaning instead would change a value stored in every World file.

## 6. `edl lsp` and the VS Code extension

The language server runs over stdio and works with any editor that supports the protocol.

- **Entry points:** compose every entry that includes the open file, using unsaved buffers in place of files on disk. Merge identical diagnostics and name the entry when only some are affected. Treat a file that no entry reaches as its own entry, with a hint.
- **Broken files:** completion, outline and navigation use the tolerant parser and keep working while a file doesn't parse.
- **Go to definition:** a property goes to the contribution it directly replaces, so repeated jumps walk down an Entity's Override/declaration/base chain and each Atom's own base chain (Hover shows the complete Provenance including sibling bases when an Entity mixes several Atoms). The lowest contribution goes to the `def` column or the catalogue entry. Bases, Override targets, References and `include` paths go to what they name.
- **Hover** shows a property's whole Provenance. If its value differs between entries, list each one.
- **Also included:** completion, find-references, formatting and a document outline.
- **Left out:** rename and quick fixes. Renaming a Definition name may need a `was` clause to keep existing Worlds intact, so it needs its own design.

The extension adds syntax highlighting for VS Code and Cursor and bundles the server, so it needs neither Node nor a checkout. Attach the `.vsix` to each GitHub release from `publish.yml`, and have the release rehearsal build it and check its contents. Document how to install it and how to connect other editors. A Zed extension and marketplace publishing can come later.

Finish with this evidence:

- Automated tests drive the real `edl lsp` process over stdio. They cover unsaved buffers, an edit to an included file and the walk from an Override to its base declaration in `examples/edl`.
- One manual pass in Cursor, from a clean install of the `.vsix`, opens the example and repeats that walk.
