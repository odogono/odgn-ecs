# EDL

EDL describes a World in text. A Build makes a World from it once, and a Migration brings a World up to date with changed text while keeping what play did ([Hero World ADRs 0004–0008](https://github.com/odogono/hero-world/tree/11d23159c8c2eb1efe4df7e713d2192ec3879844/docs/adr)). The cases in [`corpus/edl`](../corpus/edl) are the rules both implementations run. This chapter records the rules that cases settle only by example.

## References

**A Reference is a bare `$name`.** It may be followed by a path: `$name.component.property`, with integer steps into lists, such as `$b.stats.tags.1`.

- **`$name` is the entity's id,** wherever that entity is defined in the text, before or after.
- **A path is the value the EDL gives,** with the entity's atoms merged in and before defaults are applied. A value that is itself a Reference resolves through it, as does every Reference in a list or map the path leads to. A path can't step into a Reference: `$b.shape.x.path`, where `x` is `$c`, is `missing_property`.
- **These fail the Build or Migration:**
  - a name no entity has, or an atom's name: `unknown_reference`;
  - a component the entity isn't given: `missing_component`;
  - a property it isn't given, or a step past the end of a list: `missing_property`;
  - Reference values that lead in a circle: `circular`.

**A quoted string is text, always.** `"$name"`, `'$name'`, `"$5"` and `"$"` are strings, as is `"$name"` inside a list or map. Only the bare token is a Reference.

## Inheritance

- **Atoms only:** an atom or entity lists the atoms it extends: `entity gate : portal heavy {}`. Extending an entity is `invalid_extend`. Atoms that extend each other in a circle are `circular`.
- **Merging:** components merge property by property. Later bases win over earlier ones, and the definition's own properties win last. A `json` property's value is replaced whole.
- **Lineage:** each entity's bases are kept in `edl_lineage`, and a Migration reports a change to them.

## Includes

- **In place:** `include "file.edl"` puts the file's definitions where the line stands.
- **Paths:**
  - a relative path resolves against the including file;
  - `include "root:path"` resolves against a named root the Host configures, for a root name of two characters or more;
  - an absolute path is used as it is.
- **Each file is read once,** so a repeated include, or a circle of them, adds nothing.
- **The EDL's hash** covers every included file. A change to one is a change to the EDL, and needs a Migration.
- **A failed include:** a file that can't be read, or a root that isn't configured, is `include`.

## Builds and Migrations are all or nothing

A Build or Migration runs in one savepoint. If it fails for any reason, the World is left exactly as it was:

- its entities and components;
- its Definition names, saved values, Lineage and hash;
- the components its `def` blocks defined.

A Build that failed can run again, and a corrected Migration runs after a failed one. A dry run makes the whole Migration, then rolls everything back. Its plan, or its error, is the real Migration's, and `prune` is called inside it. Writes a TypeScript World holds pending are flushed before a Migration starts, so they are kept either way. An open Change Scope's writes stay pending, and proxies taken before the Migration keep working.

## What a Migration keeps

For each component the new text gives a named entity:

| The World holds | The Migration |
| --- | --- |
| no such component | adds it (`added`) |
| what the text now says | leaves it |
| what the EDL last set, saved in `edl_value` | sets it (`changed`) |
| anything else | keeps it, and lists it in `kept` |
| no saved value: a static component | sets it |
| no saved value: a Play state component | keeps it |

The saved value and the World's are compared as JSON values, not text. Key order doesn't count, and nor does `2` against `2.0`. A static component the text no longer gives is removed, and a Play state one stays. Entities without a Definition name are never touched, and only a Build makes the text's unnamed entities.

**Names:**

- **Renamed:** `entity b was a` keeps `a`'s entity under the new name. If the text still defines `a`, that is `invalid_rename`.
- **Gone from the text:** reported in `gone`, and taken out of play only by `prune`, which also forgets the name.
- **Deleted in play:** reported in `missing`, and never made again.

[`discrepancies.md`](discrepancies.md#edl) lists where the two implementations still differ.
