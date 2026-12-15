# Generators

Each runs from `impl/ts/ecs`, with `bun run <script>` or the `just` recipe of the same name.

## The EDL parser

```sh
bun run generate:edl
```

[`generate-edl-parser.ts`](generate-edl-parser.ts) compiles the grammar, [`src/edl/edl.peggy`](../src/edl/edl.peggy), with Peggy and ts-pegjs into `src/edl/parser.ts`, then formats it with Prettier. Edit the grammar, never the parser. Regenerating from an unchanged grammar leaves the committed parser byte for byte the same, so a diff in `parser.ts` means the grammar changed. The Elixir parser in `impl/elixir/odgn_ecs/lib/odgn_edl` is a rule-by-rule port of this grammar and must change with it.

## Schema text from definitions

These write text for reading, or for a project that wants its own tables. A World doesn't use them. The SQL is the older `tbl_<name>_<hash>` layout with `id`, `created_at` and `updated_at` columns. The store keeps a World in the `c_<name>` layout instead ([`docs/api.md`](../docs/api.md), Storage), so this SQL won't open as a World.

```sh
# From Component Definitions as JSON: one definition, a list of them, or nested lists
bun run generate:from-cdef --input cdefs.json \
  [--sql-out schema.sql] [--zod-out schemas.ts] [--include-entity] [--down] [--zod-no-imports]

# From an EDL file: its `def` blocks, and INSERTs for its entities
bun run generate:from-edl --input world.edl \
  [--sql-out world.sql] [--types-out components.d.ts] [--zod-out schemas.ts] \
  [--include-entity] [--down] [--zod-no-imports]
```

With no `--*-out` option, each prints to stdout. They use the library's own `cdefToSql`, `cdefToZod` and `cdefToTypes` (`@odgn/ecs`'s `schema` exports). The Zod text imports `zod`, which your project provides; `@odgn/ecs` itself doesn't depend on it.

- **`--include-entity`** adds `tbl_entity`.
- **`--down`** appends `DROP` statements.
- **`--zod-no-imports`** leaves out `import { z } from 'zod'`.
- **The EDL generator** numbers entities from 1 in order of appearance, and resolves `$name` References to those numbers.
