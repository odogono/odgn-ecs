# NorthTalk Host Manifests

[Issue #115](https://github.com/odogono/odgn-ecs/issues/115) lets authors complete and lint Component access before running a World. This plan records design decisions for the optional adapters.

## Scope

Generate manifests from a Composition and Host-supplied definitions without opening a World or executing Scripts. Both TypeScript and Elixir adapters must produce identical bytes for the same inputs. Specify the mapping and exercise both implementations with common fixtures. NorthTalk dependencies stay in the adapters.

Cover Atom and Entity Scripts, including an Entity Script supplied by an Override. Defer Service Scripts and custom Host Objects.

## Ownership and messages

Follow [ADR 0017](../adr/0017-preserve-script-ownership-in-host-manifests.md). An Atom’s Owner Kind has no Component properties. An Entity Script can read Components through `me`. On a Message Path, the receiving Entity is `the target`.

The Host supplies message declarations with receiver kinds. Leave the target unknown in Fallback Handlers and Handlers for undeclared messages. For Script-addressed messages with no receiver kinds, NorthTalk uses the Owner Kind when known.

Preserve named Element lookup by default. Strict mode omits it for Component linting. Document that strict mode can warn about valid Element names and demonstrate a misspelling with `northtalk lint --manifest`.

## Script owners and shared sources

Generate one Host Manifest per Script owner. Copies of an Atom Script on different Message Paths share the Atom’s manifest. When several owners use the same Script file, check the file separately for each owner and identify the owner in the results. Let authors select the manifest explicitly for editor completion.

For example, a gate and a chest can share `open.talk`. If only the gate has `position`, strict mode should flag the chest’s use of that Component without rejecting the gate’s use.

## Component properties

Combine the Host’s [Component catalogue](../../spec/store.md#component-catalogue) with inline EDL Component Definitions. Fail generation with a diagnostic naming any missing definition.

- By default, expose every registered Component as a read-only Entity property.
- In strict mode, expose only the Components established by the owner’s Composition. Include inherited Components and those added by an Override. For Atom Scripts this narrows the receiving Entity, while the Atom’s own `me` stays propertyless. Do not infer Components added during play.

In both modes a Component can be removed at runtime. Give each property an optional Map Shape so a missing Component can yield Nothing. A present Component has every column key in declaration order. For nullable columns make the value optional, leaving the key present. An `eid` value is an Entity Handle or Nothing, even when the stored ID is required.

Map the [Store column types](../../spec/store.md) to NorthTalk Shapes using the adapter’s runtime conversions.

| Column type                                                        | Shape before applying nullability |
| ------------------------------------------------------------------ | --------------------------------- |
| `int`, `float`                                                     | Number                            |
| `boolean`                                                          | Boolean                           |
| `string`, `email`, `enum`, `datetime`, `date`, `time`, `timestamp` | Text                              |
| `array`                                                            | List of Value                     |
| `json`                                                             | Value                             |
| `eid`                                                              | Optional Entity Handle            |

## Generation API

Each adapter provides a pure function accepting a Composition, Host-supplied Component Definitions, message declarations and generation options. It returns manifest data and diagnostics. The caller controls file I/O.

Select only Atoms and Entities with their own Script declaration. An inherited Script remains bound to the declaring Atom. An Override that supplies a Script binds it to the target Entity. Resolve the Script path relative to the file that supplied it, including when that file is an Override. Generation does not require the Script file to exist. NorthTalk handles source loading, compilation and linting.

Identify named owners by their kind and name. Identify an anonymous Entity by its zero-based declaration index within the Composition. Reordering declarations can change that identity. Generation never predicts a runtime Entity ID.

## Command line and output

Provide a separate `ecs-talk` command for generation and CI. Keep NorthTalk dependencies out of `edl-tools` and core.

Write a dedicated output directory. Its deterministic `index.json` associates each Script path with its owners and their manifest files. Escape unsafe names deterministically and prevent filename collisions. For example, two Atoms, a named Entity and an anonymous Entity might produce the following files.

```text
manifests/
  index.json
  atom-gate.talk-manifest.json
  atom-chest.talk-manifest.json
  entity-north_gate.talk-manifest.json
  anonymous-3.talk-manifest.json
```

With `--check`, regenerate in memory, report missing, changed and obsolete generated files, and leave the filesystem untouched. Exit `0` for a match, `1` for differences and `2` for invalid inputs.

## CLI distribution and configuration

Ship `ecs-talk` in `@odgn/ecs-talk-tools`, a Node.js and Bun authoring package for both TypeScript and Elixir projects. It depends on `@odgn/ecs-talk` and `@odgn/edl-tools`. Runtime applications can install the adapter alone.

Generate from one explicit EDL entry point per invocation. Use separate output directories for different Worlds.

```sh
ecs-talk manifest world.edl --out manifests
ecs-talk manifest world.edl --out manifests --messages messages.json --strict --check
```

Discover the nearest `edl.json` for its catalogue and include roots. Follow the existing [EDL command conventions](../../impl/ts/edl-tools/README.md#configuration-edljson) for `--project`, `--catalogue`, `--root` and `--no-config`. The explicit entry selects the Composition even when the project lists several entries.

Keep NorthTalk configuration separate. The optional `--messages` file wraps NorthTalk message declarations in a versioned JSON document. Without it, declare no messages. The Owner Kind still informs completion for `me`.

Include the adapter’s built-in clock and World grants according to `worldAccess`, which defaults to `full`. Defer custom Host capabilities, libraries and well-known objects. Even in strict mode, keep the generic Entity Kind for `eid` references and Entity Handles returned by World operations. The referenced Entity may have different Components from the owner or receiver.

## Regeneration safety

Validate all inputs before writing. Remove obsolete manifests only when the previous generated index identifies them and their paths are safely contained in the output directory. Reject unsafe paths and preserve unrelated files. Apply the same safety checks in read-only `--check` mode.

## Portability and validation

Version the message input and output index independently, starting each at version 1. Use NorthTalk’s Host Manifest format directly with a stable ECS Host identifier and version. For an unsupported version, identify the file, the supplied version and the versions the generator accepts.

After resolving each Script relative to its declaration, record its path relative to the entry file’s directory using forward slashes. Use deterministic ordering, UTF-8 and LF line endings. Exclude absolute machine paths, timestamps and runtime IDs.

Collect all independently detectable errors before failing. Include source locations and owner names where available. Reject malformed message declarations, duplicate selectors, unknown receiver kinds and conflicting Component Definitions. Validation failures produce diagnostics only and leave any existing output unchanged.

## Delivery and acceptance

Deliver each stage in its own pull request.

| Stage                                 | Status    | PR                                                   | Spec                                             |
| ------------------------------------- | --------- | ---------------------------------------------------- | ------------------------------------------------ |
| 1. Shared mapping and adapters        | Complete  | [#157](https://github.com/odogono/odgn-ecs/pull/157) | [Mapping](../../spec/manifests.md)               |
| 2. Authoring CLI                      | Complete  | [#158](https://github.com/odogono/odgn-ecs/pull/158) | [CLI](../../spec/manifests.md#authoring-command) |
| 3. NorthTalk integration and examples | Complete  | [#159](https://github.com/odogono/odgn-ecs/pull/159) | [CLI](../../spec/manifests.md#authoring-command)                                                |

1. **Shared mapping and adapters.** Specify the mapping, add common corpus fixtures and implement the pure generation APIs in TypeScript and Elixir together. Assert byte-identical output, including two Atom Scripts whose receiving Entities have different Components in strict mode.
2. **Authoring CLI.** Ship `@odgn/ecs-talk-tools` with project discovery, message input, safe regeneration and read-only CI checks. Test the command on Node.js and Bun.
3. **NorthTalk integration and examples.** Run automated tests against the pinned NorthTalk tooling. Provide a runnable example and editor instructions for selecting a manifest and regenerating after an edit.

The [runnable example](../../examples/manifests) and [integration check](../../tools/northtalk/manifests.ts) cover stage 3. Run `northtalk lint --manifest` on valid inherited Component access and a strict-mode misspelling. Assert the actual advice because the linter can exit successfully even when it reports a typo. Demonstrate completion for an inherited Component, edit the EDL, regenerate and verify that completion changes. Exercise both Atom fixtures and check one shared Script separately for two owners, identifying which owner receives the advice.
