# EDL authoring tools

[Issue #116](https://github.com/odogono/odgn-ecs/issues/116) gives authors a command line and an editor integration that check, compare, format and navigate EDL before a World starts. All six stages and their follow-up PRs have merged.

| Stage                                  | Depends on | Implementation                                                                                                       | Current rules                                                                                                               |
| -------------------------------------- | ---------- | -------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| 1. Strict `def` blocks                 | None       | Merged [#144](https://github.com/odogono/odgn-ecs/pull/144)                                                          | [Composition](../../spec/edl.md#composition) and [Validation and diagnostics](../../spec/edl.md#validation-and-diagnostics) |
| 2. Component catalogue                 | None       | Merged [#146](https://github.com/odogono/odgn-ecs/pull/146)                                                          | [Component catalogue](../../spec/store.md#component-catalogue)                                                              |
| 3. `edl check`                         | 2          | Merged [#147](https://github.com/odogono/odgn-ecs/pull/147) and [#151](https://github.com/odogono/odgn-ecs/pull/151) | [`impl/ts/edl-tools/README.md`](../../impl/ts/edl-tools/README.md)                                                          |
| 4. `edl compare`                       | 3          | Merged [#148](https://github.com/odogono/odgn-ecs/pull/148) and [#152](https://github.com/odogono/odgn-ecs/pull/152) | [`impl/ts/edl-tools/README.md`](../../impl/ts/edl-tools/README.md)                                                          |
| 5. `edl fmt`                           | 1, 3       | Merged [#149](https://github.com/odogono/odgn-ecs/pull/149) and [#153](https://github.com/odogono/odgn-ecs/pull/153) | [`impl/ts/edl-tools/README.md`](../../impl/ts/edl-tools/README.md)                                                          |
| 6. `edl lsp` and the VS Code extension | 4, 5       | Merged [#150](https://github.com/odogono/odgn-ecs/pull/150) and [#154](https://github.com/odogono/odgn-ecs/pull/154) | [`impl/ts/edl-tools/README.md`](../../impl/ts/edl-tools/README.md)                                                          |

The table links to the implementation and current rules for each stage. The sections below record the design. See the [CLI guide](../../impl/ts/edl-tools/README.md) for available options.

Stages 1 and 2 share their spec, corpus cases and implementations under [ADR 0001](../adr/0001-shared-behaviour-changes-every-implementation-in-one-pr.md). Stages 3 to 6, including the opt-in CI flags, are implemented once in TypeScript under [ADR 0015](../adr/0015-write-edl-authoring-tools-once-in-typescript.md).

The first five stages are useful without the sixth. If the editor work runs late, [0.6](https://github.com/odogono/odgn-ecs/issues/112) can ship without it.

## Packages

- **`@odgn/edl-tools`** in `impl/ts/edl-tools` provides the `edl` command. It is published to npm with the other packages and runs on Node or Bun. An Elixir author needs Node but no TypeScript project. `@odgn/ecs` gains no dependencies.
- **The VS Code extension** in `impl/ts/edl-vscode` is a private package.

Neither needs NorthTalk or a running World. Script checks belong to [#115](https://github.com/odogono/odgn-ecs/issues/115).

## 1. Strict `def` blocks

Report `syntax` at the first token the column grammar doesn't recognise, including a second column on the same line. `def p { x: int }` stays valid. An unquoted `default` runs to the end of the line, so allowing several columns on one line would be ambiguous.

Report `duplicate_definition` when two `def` blocks in the composed files share a name. Point to the later block and give the earlier one as a related location.

## 2. Component catalogue

Hosts usually declare Components in code, where EDL tools can't see them. A [Component catalogue](../../GLOSSARY.md) is a JSON file that lists them.

- [ADR 0016](../adr/0016-version-the-component-catalogue-independently.md) explains the independent version. The [Store spec](../../spec/store.md#component-catalogue) defines the format, validation and byte-identical exports from a collection of Component Definitions in either language.
- In the tools, reject unsupported versions, unknown fields, duplicate names and invalid definitions. Report the catalogue location and reason as a configuration failure (exit 2 in the CLI). Never continue as if the catalogue had been omitted.
- Show Hosts how to commit the file and check it against a fresh export in their own tests. The tools never run Host code, so they can't detect a stale catalogue.

[#115](https://github.com/odogono/odgn-ecs/issues/115) can read the same file.

## 3. `edl check`

### Configuration

An [EDL project](../../GLOSSARY.md) groups entry points that share configuration. For `check`, add `--project <path>` as an alias for the existing `--config <path>`. The path names the `edl.json` file, relative to the working directory. This lets a project select a shared file outside its directory. Otherwise find `edl.json` by walking up from the named file or, with no file, the working directory. Its paths are relative to itself, and command-line flags override each field:

```json
{
  "entries": ["world.edl"],
  "roots": { "shared": "../shared/edl" },
  "catalogue": "components.json"
}
```

With no file, `edl check` checks every configured entry point. If it has neither a project nor a file, show how to supply one and exit 2.

In a configured project, `edl check shared.edl` checks every configured entry point that reaches the file, just as the editor does. An Override in an included file may depend on a target declared by the entry point. Merge identical diagnostics and identify the affected entries when they differ. If the checker finds no consumer and cannot finish traversing the project, report the blocking entries and their errors. Only when traversal confirms that no configured entry reaches the named file, check it as its own entry with the project roots and catalogue. Give the same hint as the editor. Without a config, treat the named file as the entry point.

### Errors and warnings

An **error** means that a Build of the entry point into an empty World would fail. A **warning** marks a likely mistake or a constraint that cannot be decided before the Build. Warnings leave the exit status alone by default. With `--warnings-as-errors`, any warning makes the check fail but retains its warning severity in JSON. Independently, `--require-catalogue` makes a missing catalogue a configuration failure (exit 2).

- Extract the parts of Preflight's schema checks that need no World from `reload/validate.ts` and use them in both places. Reuse the Store's kinds, such as `unknown_property`, `invalid_value` and `missing_value`. Use Provenance to point to the declaration that supplied the value.
- Treat the catalogue as already defined, then apply `def` blocks over it as a Build does. An incompatible change is an error. A compatible change uses the `def` and gives a warning.
- Apply [Store uniqueness rules](../../spec/store.md#writing-and-reading-components) to non-null values. With `case_insensitive`, ASCII case differences alone make `"Gate"` and `"gate"` clash. Report a definite clash as an error.
- Warn when a possible clash depends on the clock. This includes two Entities that both omit a unique property defaulting to `current_date`, as well as one omission and an explicit date. The Store resolves each default at write time, so even two writes in one Build can straddle midnight UTC. Never decide a future Build's outcome from the date of the check.
- A raw number in an `eid` property gives a warning that suggests a `$name` Reference, because the number depends on allocation order. If the Build would also refuse it, report the error instead.
- A schema or value mistake in an unused Atom gives a warning, as does a map that repeats a key. An inheritance mistake such as a missing base is still an error, because [Composition validates every declaration](../../spec/edl.md#validation-and-diagnostics).
- A supplied catalogue is exhaustive. Using a Component on an Entity that neither the catalogue nor a `def` declares is an error. Without a catalogue, skip schema checks for undeclared Components and report that validation is incomplete.
- Follow includes from successfully parsed files only. Report the core parser's first error in each reachable file. Continue with sibling includes after a failure and suppress semantic diagnostics for the affected entry point until it parses. This traversal needs no tolerant parser.

Test the error rule directly: for deterministic cases, `edl check` with a catalogue reports an error exactly when a Build into an empty World with those definitions fails. Test clock-dependent warnings against Builds on dates that produce both outcomes.

### Output

Print `file:line:column` with the message for people. `--json` prints one object with a `version` field and the existing diagnostic shape plus a severity.

| Exit status | Meaning                                                                                                                                                                                      |
| ----------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 0           | Success                                                                                                                                                                                      |
| 1           | `check` found errors or warnings treated as errors, `fmt` refused a file, `fmt --check` found unformatted files or `compare --check` found differences that count under the selected options |
| 2           | The command couldn't run: bad usage, missing required configuration, an unreadable entry file or invalid input to `compare`                                                                  |

Start `examples/edl` in this stage, with a generated file, authored Overrides, a catalogue and an `edl.json`. CI runs `edl check` on it. Extend the package check to install the packed tarball and run `edl` on Node.

## 4. `edl compare`

Take two entry point paths. Discover the nearest `edl.json` independently for each side. For files outside a project directory, allow `--left-project <path>` and `--right-project <path>` to select the respective configuration files relative to the working directory. An override on one side leaves discovery on the other unchanged.

Report a [Comparison](../../GLOSSARY.md) of effective values after inheritance, Overrides and References.

- **Named Entities** match by Definition name. Follow `was` when the old name exists on the left and is gone from the right. Reject ambiguous matches with exit 2 and point to the competing claims.
- **References** to a matched Entity preserve identity across a rename, even inside lists and maps. Report the rename once. Changing `$gate` to `$north_gate` to follow it leaves the target unchanged. Quoted strings still compare as text.
- **Atoms and Component Definitions** match by name and have their own sections. Count changes to unused Atoms for `--check`. Compare References symbolically where Composition leaves them unresolved.
- **Anonymous Entities** have no identity. Compare them as a multiset, ignoring order and retaining empty Component presence. Three identical rocks becoming two is one removal.
- **Defaults** aren't applied, so an omitted property differs from one set explicitly.
- **Lineage** changes are listed separately. Moving a value into an Atom without changing any result reports no value changes.
- **Provenance** changes have their own section even when the value and Lineage stay the same. Moving an assignment from an Entity to an Override is one example. Ignore Provenance-only changes for `compare --check` unless `--include-provenance` is set.
- When both sides supply catalogues, report their differences separately from the Comparison. A changed Host default can affect a Build even when the Compositions agree. Count catalogue differences for `compare --check` only with `--include-catalogue`. That option requires both catalogues. If either is absent, name the missing side and exit 2. Without the option, proceed even if only one side has a catalogue.

Treat the two entry files as corresponding sources regardless of filename. Compare other source paths relative to each project. Moving an assignment between included files changes Provenance. Ignore changes to line and column alone. Resolve Script paths against the supplying file before comparing their project-relative locations. Script contents and compilation belong to [#115](https://github.com/odogono/odgn-ecs/issues/115).

Group effective changes by the winning declaration on each side. If a value came through a Reference, use the declaration that supplied the target's value. For a list or map with several contributing declarations, show each changed element under its own origin. Count the assigned property once across all groups. Show earlier contributions too:

```
position.x  0 → 5    atom gate, world.edl:3:21 (was world.edl:3:21)
  12 Entities: gate_1, gate_2, …
  unchanged: gate_42, Override at main.edl:9:23
```

`--json` lists every Entity in full. Use typed values to distinguish References from quoted strings at every nesting depth and omission from explicit `null`. The output says that conflicts with play need [Preflight](../../spec/edl.md#preflight) against the live World.

Plain `compare` exits 0 when it finds differences. Comparing git revisions is out of scope.

## 5. `edl fmt`

Add the tolerant parser in this stage. It keeps the whole source text, with comments and exact ranges, and returns a tree even for broken input. Run it over every EDL source in the corpus and require it to agree with the core parser on each valid one.

Format only explicitly named files, in place. Accept multiple paths and never follow includes to select more files. For pipelines, read stdin and write formatted text to stdout. `--check` writes nothing.

There is one layout with no style options.

- Indent by two spaces, with one property per line in expanded blocks.
- Keep a block on one line if the author wrote it that way and it fits in 100 columns.
- Put commas between list items and none between map pairs.
- Reduce runs of blank lines to one.
- Keep comments, declaration and property order, and the original spelling of strings and numbers. Leave the inside of strings alone, including line breaks.
- Preserve the file’s line endings outside strings. Use LF for new files. Keep tokens together where the grammar requires them on the same line.

Before writing, parse the original and formatted text with the core parser and compare their syntax trees ignoring locations. Leave the affected file untouched and exit 1 on syntax errors or a failed equivalence check. This works even on a standalone Override whose target is declared elsewhere.

Test that formatting twice gives the same text as formatting once, and that the Composition is unchanged apart from its hash and locations. Include comments in every position the grammar allows, quoted text and multiline strings.

Lead the formatter documentation with the Migration consequence. When formatting changes the source text, it changes the EDL hash. A World built from the old text needs a Migration even when all effective values stay the same. Hashing composed meaning instead would change a value stored in every World file.

## 6. `edl lsp` and the VS Code extension

The language server runs over stdio and works with any editor that supports the protocol.

- **Entry points:** discover EDL projects in the editor's open folders. For each project, compose every entry that includes the open file, using unsaved buffers in place of files on disk. Merge identical diagnostics and name the entry when only some are affected. Treat a file that no entry reaches as its own entry, with a hint.
- **Unsaved configuration:** use open buffers for `edl.json` and catalogues too. Report configuration errors at their source and suspend checks that need the invalid configuration. Never silently reuse stale definitions.
- **Broken files:** keep syntax diagnostics, completion, outline and navigation available through tolerant recovery. Withhold downstream semantic diagnostics for entries blocked by syntax errors. Resume them on successful parsing and report any Composition errors. Continue checking unaffected entries.
- **Completion:** rank suggestions valid in every context first. Label other suggestions with the projects or entries where they apply. Keep diagnostics for contexts where the suggestion is invalid.
- **Go to definition:** a property goes to the contribution it directly replaces, so repeated jumps walk down an Entity's Override/declaration/base chain and each Atom's own base chain (Hover shows the complete Provenance including sibling bases when an Entity mixes several Atoms). The lowest contribution goes to the `def` column or the catalogue entry. Bases, Override targets, References and `include` paths go to what they name. When contexts disagree, return all distinct applicable destinations for the editor's location picker.
- **Hover** shows a property's whole Provenance. If its value differs between entries, list each one.
- **Also included:** find-references, formatting and a document outline.
- **Left out:** rename and quick fixes. Renaming a Definition name may need a `was` clause to keep existing Worlds intact, so it needs its own design.

The extension adds syntax highlighting for VS Code and Cursor and bundles the server, so it needs neither Node nor a checkout. Attach the `.vsix` to each GitHub release from `publish.yml`, and have the release rehearsal build it and check its contents. Document how to install it and how to connect other editors. A Zed extension and marketplace publishing can come later.

### Verification

- Automated tests drive the real `edl lsp` process over stdio. They cover unsaved buffers, an edit to an included file and the walk from an Override to its base declaration in `examples/edl`. Exercise unsaved configuration and catalogue changes, conflicting contexts and recovery from a syntax error in one entry. Check ranges with an emoji before a Reference on a CRLF line. Convert one-based Unicode code point positions to zero-based positions using the negotiated LSP encoding (UTF-16 by default).
- A clean installation in Cursor 3.29.15 passed the extension-host check on the final revision of [#154](https://github.com/odogono/odgn-ecs/pull/154). Go to Definition followed `position.x` from the Override through the Entity and Atom to the catalogue column. Unsaved errors appeared on both project files.
- The [manual Cursor walkthrough](../../impl/ts/edl-vscode/README.md#check-the-installation) passed on 2026-12-28 with a clean install of the packaged extension. Starting on `x: 6` in `world.edl`, three F12 jumps reached `x: 5` in `generated.edl`, `x: 0` in `shared/atoms.edl` and the `x` column in `components.json`.
