# @odgn/ecs-talk-tools

Generate NorthTalk Host Manifests for one EDL entry point before opening a World. TypeScript and Elixir projects use the same command on Node.js or Bun. No Script files or running Host are required.

```sh
npm install --save-dev @odgn/ecs-talk-tools
npx ecs-talk manifest world.edl --out manifests
npx ecs-talk manifest world.edl --out manifests --check
```

In this repository use `bun impl/ts/ecs-talk-tools/src/cli.ts` in place of `npx ecs-talk`. For example, run this from the repository root.

```sh
bun impl/ts/ecs-talk-tools/src/cli.ts manifest corpus/manifests/world.edl \
  --catalogue corpus/manifests/components.json --strict --out dist/manifests
```

Try the [runnable NorthTalk example](../../../examples/manifests) to lint a shared Script for each owner and change completion in Cursor or VS Code.

## Project settings

Pass one explicit entry and a dedicated output directory for each World. The nearest `edl.json` above the entry supplies the catalogue and named include roots. The command composes only the explicit entry, even if the project lists other entries.

| Option                                       | Effect                                                                                                                                    |
| -------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `--project path`, `--config path`, `-c path` | Use a specific `edl.json`.                                                                                                                |
| `--no-config`                                | Skip discovery. Incompatible with an explicit project.                                                                                    |
| `--catalogue path`                           | Supply or replace the Component catalogue. Define every used Component inline or in the catalogue, including `script`.                    |
| `--root name=dir`                            | Add or replace a named include root. Repeat for different roots.                                                                          |
| `--messages path`                            | Read a versioned JSON document of Host declarations. Defaults to no messages.                                                             |
| `--world-access mode`                        | Grant `full` (default), `read-only` or `none` access to World operations. The clock remains available.                                    |
| `--strict`                                   | Narrow the receiving Entity to composed Components and omit named Elements. This catches misspellings but can flag valid Element lookups. |
| `--check`                                    | Compare the expected index and manifests without writing.                                                                                 |

Command-line paths resolve from the working directory. Paths inside `edl.json` resolve from the configuration directory.

## Messages

For example, save the following as `messages.json` and add `--messages messages.json` to both commands.

```json
{
  "version": 1,
  "messages": [{ "name": "open", "receivers": ["entity"] }]
}
```

This tells NorthTalk that `the target` in an `open` Handler is an Entity. In an Atom Script use `the position of the target` to read its Component. In an Entity Script `the position of me` reads the owner's Component. Undeclared messages leave the target unknown.

## Generated files and CI

Each `index.json` binding identifies a Script owner, its entry-relative source and the manifest filename inside the output directory. A file shared by two owners has separate bindings. For example, a gate Atom produces the following index when it is the only owner.

```json
{
  "bindings": [
    {
      "manifest": "atom-gate.talk-manifest.json",
      "owner": { "kind": "atom", "name": "gate" },
      "src": "shared.talk"
    }
  ],
  "version": 1
}
```

Commit the generated directory and run the same command with `--check` in CI. Exit `0` means generation succeeded or all bytes matched. Exit `1` reports missing, changed or obsolete output on stderr. Exit `2` indicates invalid input, unsafe output or an I/O failure. This command does not lint Scripts.

Regeneration validates the existing index and output targets first. It removes obsolete manifests only for previously indexed owners. Keep unrelated files outside generated names. An invalid index, a conflicting unindexed file or a symlink at a generated path blocks regeneration. Writes are staged and the index is replaced last. Use one writer at a time.
