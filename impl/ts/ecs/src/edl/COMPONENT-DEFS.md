Component Definitions (def)

Overview

- Define component schemas inline with EDL using `def <name> { ... }` blocks.
- Parsed alongside `atom` and `entity` definitions by the Peggy grammar.
- Output shape matches tests: `{ type: 'component', id, tableName?, columns: [...] }`.

Syntax

- Column: `<name>: <type> [flags...]`
  - Write one column per line (a single column may sit on the same line as `{` and `}`, as in `def p { x: int }`).
  - Flags
    - `null` — optional (default); emitted as no `optional` field
    - `not null` — required; emitted as `optional: false`
    - `is_unique` — unique; emitted as `isUnique: true`
    - `default <value...>` — default; emitted as `default: '<raw string>'` (or parsed value for `json` columns)
      - Everything after `default` on the same line (up to an unquoted `#` comment, line break, or `}`) becomes the default value string
      - Quotes and spaces are preserved, e.g. `default "hello world"`
  - Any unrecognised token on a column line (including a second column on the same line, misspelt flags, or `default` with no value) is a `syntax` error at the first unrecognised token.
- Repeating a `def` name across composed files fails Composition with `duplicate_definition`, even when both declarations are identical.

Example

```
def user {
  name: string null
  email: email not null is_unique
  age: int default 0
  height: float default 0.0
  is_active: boolean default true
  created_at: datetime default current_timestamp
}
```

Mixed Content

- `def` blocks can appear before/after `atom`/`entity` blocks.
- Comments (`# ...`) are supported and may appear on the same line; text after `#` is ignored.

Atoms and Entities

Overview

- Atoms are reusable templates of components: `atom <name> { <components> }`.
- Entities can include components directly or extend atoms/entities.
- Atoms can now extend other atoms with the same `:` syntax as entities.

Syntax

- Atom with no base: `atom Name { ComponentA { ... } ComponentB { ... } }`
- Atom with bases: `atom Name: BaseA BaseB { ... }`
  - Multiple bases are space‑separated; rightmost wins on property conflicts.
- Entity with bases: `entity Name: Base1 Base2 { ... }`
  - Only Atoms can be bases. Forward references are supported.
- Identifiers or quoted strings are allowed for names in these positions.

Resolution Rules

- Inheritance merges component objects shallowly per component key.
  - Rightmost base overrides earlier bases; explicit properties inside the
    derived atom/entity override inherited ones.
- Circular inheritance is detected and reported as an error.
- An unknown base fails Composition with `unknown_atom`. Extending an Entity gives `invalid_extend`.

Examples

```
# Atom inheritance
atom base { thing { size: 10 weight: 20 } }
atom child: base { thing { size: 15 } }

entity chest: child {}

# Multiple inheritance with rightmost precedence
atom base1 { thing { size: 1 weight: 2 } }
atom base2 { thing { size: 10 } }
entity combined: base1 base2 {}
```
