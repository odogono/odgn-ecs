# NorthTalk Host Manifests

The optional Talk adapters describe the Host to [NorthTalk tooling](https://github.com/odogono/odgn-talk/blob/main/spec/09-embedding.md) before a World starts. The generator takes an [EDL Composition](edl.md), Host Component Definitions, message declarations, a strict flag and a World access policy. Definitions and messages default to empty lists, strict defaults to false and access defaults to full.

Generation reads only those inputs. It never opens a World, allocates Entity IDs, evaluates defaults against the clock, loads files, runs Scripts or calls the Host. The Host supplies the same definitions and messages it uses at runtime. This mapping covers Atom and Entity Scripts, the built-in grants and the built-in Object Kinds. Services, custom grants, libraries and well-known objects are outside its scope.

## Bindings

Return one binding per direct Script declaration, in Composition order within Atoms first and Entities second. Each binding contains an owner, a source path and the complete UTF-8 Host Manifest JSON ending in one LF.

- Select a declaration only when its own `script.src` has a non-empty string as the winning source value. Include a Script supplied by an Override. Inheritance alone creates no binding. Copies of an Atom Script on different Message Paths share the same manifest.
- An owner has a kind (`atom` or `entity`) and a name. For an anonymous Entity replace the name with its zero-based index among **all** Entities in the Composition. Reordering declarations can change this index.
- Resolve the original Script path against the directory of the winning assignment, including assignments in Overrides. Express the result relative to the entry directory, using POSIX separators and normalising `.` and `..`. A pathless source starts in `.`. Use absolute entry paths with filesystem includes so all origins share one path base. Reject paths whose relationship requires guessing a working directory.
- Never merge bindings by source path. For a shared file, lint each binding separately and label the results by owner. In an editor select the manifest for the owner under investigation.

## Owners and receivers

Follow [ADR 0017](../docs/adr/0017-preserve-script-ownership-in-host-manifests.md). Each manifest declares the propertyless `atom` and the generic `entity`. Both declare `atom` as a possible parent. An Atom Script always has Owner Kind `atom`. Its `me` cannot read Components. For example, a gate Atom reads `the position of the target` in a Handler for an Entity message. An Entity Script can read `the position of me`.

| Mode    | Entity Script Owner Kind and declared Entity message receiver       | Named Elements                                        |
| ------- | ------------------------------------------------------------------- | ----------------------------------------------------- |
| Default | `entity`, exposing all registered Components                        | Present on `entity`, returning generic Entity Handles |
| Strict  | `receiver`, exposing the Components in this owner's composed blocks | Omitted on both Entity Kinds                          |

The strict `receiver` is a tooling description of an Entity, with the same possible parent as `entity`. Include inherited blocks and Overrides. For a named Entity include the `edl_definition` that Build supplies. For an Atom use only the Atom's composed blocks, independent of any particular Entity extending it. A receiving Entity can add more Components. Do not infer additions during play. In both modes, World lookups, message arguments of kind `entity` and `eid` references keep the generic Kind. A gate's destination can be a room with different Components.

Named Elements permit arbitrary property names, so NorthTalk suppresses unknown-property advice on that Kind. Strict mode can catch a misspelling and can also warn about a valid Element lookup. Neither mode changes runtime behaviour.

## Component properties

Validate Host definitions by the [Component catalogue rules](store.md#component-catalogue). Include the built-in `edl_definition` (unique required text column `name`) when absent. Apply inline definitions in order, using the Store's compatible redefinition rules. Every authored Component block needs a definition, even on a declaration without its own Script. The reserved `edl_definition` cannot be authored in EDL. Checking instance values and simulating Build remain separate tasks.

Expose each selected Component as a read-only property with Shape `{"optional":{"map":[...]}}`. A Component can be removed at runtime. Each present Map has all column keys in declaration order. A nullable column wraps its value Shape in `optional` once. Its key stays required.

| Column                                                             | Value Shape                                                                               |
| ------------------------------------------------------------------ | ----------------------------------------------------------------------------------------- |
| `int`, `float`                                                     | `"number"`                                                                                |
| `boolean`                                                          | `"boolean"`                                                                               |
| `string`, `email`, `enum`, `datetime`, `date`, `time`, `timestamp` | `"text"`                                                                                  |
| `array`                                                            | `{"list":"value"}`                                                                        |
| `json`                                                             | `"value"`                                                                                 |
| `eid`                                                              | `{"optional":{"object":"entity"}}` even for a required ID, because the Handle may be gone |

## Messages and grants

Accept NorthTalk Manifest message records with a unique selector `name`, optional `args` and `receivers` arrays (each defaults to empty), optional text `description` and optional text array `examples`. Reject unknown fields. Check selector names and argument labels against the pinned language grammar. A labelled selector must match the argument count. Accept NorthTalk argument Shapes for primitive kinds, any, value, lists, maps, alternatives, optional values, literals, quantities, unit kinds and the two built-in object kinds. Preserve argument, map field and example order.

All message text must be valid Unicode. Normalise text literals to NFC as NorthTalk does for Text Values. A plain JSON number must decode to a safe integer, so `3.0` and `1e2` become `3` and `100`. For `$dec` and `$quantity` use canonical decimal text with at most 34 significant digits and 6,176 fractional places. Count trailing fractional zeros as significant after the first nonzero digit. Reject negative zero, leading integer zeros and exponents in tagged numbers. A safe integer without a fractional part uses the plain number form instead of `$dec`.

Receiver names must be distinct members of `atom` and `entity`. In strict mode rewrite the latter to `receiver` only in the receivers list. For example, `{"name":"open","receivers":["entity"]}` lets NorthTalk infer the receiving Entity for `the target`. Empty receivers mean a Script-addressed message whose target defaults to the Owner Kind. Undeclared messages and Fallback Handlers leave the target unknown.

Always grant `clock.now` returning an Instant. Full access grants all World operations. Read-only access grants `find`, `named` and `resolve`. No access omits the World grant. Use the adapter's Operation declarations and costs. Each property read costs one fuel, a missing setter costs zero and Element count, index and name lookup each cost two. Allocation costs are zero.

## Output and errors

Use NorthTalk's canonical Host Manifest encoding with Host kind `odgn-ecs`, Host version `1` and language `1.0-rc.6`. Sort named collections and receiver names by Unicode scalar value. Preserve the field order of NorthTalk's `exportManifest`, escape control characters as lowercase four-digit Unicode escapes and omit empty descriptions and examples. Include no timestamps, machine paths or runtime IDs.

Collect independent diagnostics for invalid options, invalid or duplicate messages, invalid or incompatible definitions, missing definitions and unresolvable paths. Check duplicate selectors even if a record with a valid name has unexpected fields. Identify the owner and source location when available. On any error return no bindings. No Script declarations is a successful empty result.

The [common fixtures](../corpus/manifests) fix the bytes for both modes and demonstrate how two Atoms can use one Script with different receiving Entity properties.

## Authoring command

The [Node.js and Bun CLI](../impl/ts/ecs-talk-tools/README.md) serves projects in either language. `ecs-talk manifest <entry.edl> --out <directory>` composes exactly one explicit entry. Use the nearest `edl.json` for roots and catalogue unless the caller selects another project or disables discovery. Resolve CLI overrides against the working directory. Use the physical entry directory for discovery and resolve directory aliases on the entry directory and named roots before Composition. Preserve include spellings below those directories when resolving Script paths. Script files need not exist. Pass `--strict` and `--world-access full|read-only|none` to select the mapping above.

The optional `--messages` document has exactly `version` (the number 1) and `messages` (an array of the declarations above). The independent `index.json` format has exactly `version` (the number 1) and `bindings` (an array in generation order). Each binding names its `owner`, entry-relative `src` and output-relative `manifest`. For example, `{"kind":"entity","index":2}` identifies an anonymous owner. Encode the index as UTF-8 JSON with two-space indentation and a final LF.

Manifest filenames end in `.talk-manifest.json`. Prefix a named owner with `atom-` or `entity-` and an anonymous index with `anonymous-`. Keep lowercase ASCII letters, digits, underscores and hyphens in names. Escape every other UTF-8 byte as `~` and two lowercase hexadecimal digits, including uppercase letters to avoid case-folding collisions. For an escaped name over 200 characters use `~long-` and the lowercase SHA-256 hex digest of the original UTF-8 name. Reject collisions.

Validate all bindings before changing output. Only a previous index binding whose filename matches the one derived from its owner authorizes removing an obsolete file. Reject duplicate bindings, links at the output directory or generated paths, and non-regular file targets. Reject an unindexed manifest at a desired path even if its bytes match. Leave unrelated files alone. Stage changed files and publish the index last.

`--check` performs no writes. Compare exact bytes, including the index, and report missing, changed and obsolete files. Exit with 0 on success, 1 for differences in check mode or 2 for invalid input, unsafe paths or I/O errors.
