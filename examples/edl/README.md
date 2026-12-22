# EDL authoring example

A small multi-file EDL project demonstrating `@odgn/edl-tools`:

- `edl.json` configures the entry point (`world.edl`), the `shared` include root (`./shared`), and the Host Component catalogue (`components.json`).
- `shared/atoms.edl` defines reusable base Atoms (`room` and `gate`).
- `generated.edl` simulates a generated layout including `shared:atoms.edl`.
- `world.edl` composes `generated.edl` with authored Overrides and extra Entities.

Check it from the repository root:

```sh
bun run check:edl
```

Or with `--json`:

```sh
bun impl/ts/edl-tools/src/cli.ts check --json examples/edl
```
