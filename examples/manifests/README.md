# Complete and lint NorthTalk Scripts before running a World

Run `bun install` and then `bun run check:northtalk` from the ECS repository root. The check fetches the pinned NorthTalk source, runs its CLI and language server against a temporary copy of this example and removes the copy. It also checks the two Atom owners in the [shared corpus](../../corpus/manifests). It never executes a Script.

## Try the two owners

Run these commands from the ECS repository root. The first command generates three strict manifests. Open `dist/example-manifests/index.json` to see which owner uses which file.

```sh
bun impl/ts/ecs-talk-tools/src/cli.ts manifest examples/manifests/world.edl \
  --strict --messages examples/manifests/messages.json --no-config --out dist/example-manifests
```

NorthTalk ships its CLI in its source workspace. To run the pinned version by hand, use a temporary checkout.

```sh
nt=$(mktemp -d)
git -C "$nt" init -q
git -C "$nt" fetch --depth=1 https://github.com/odogono/odgn-talk.git e78046dfc8d16c372872d28a815fe5c066753aeb
git -C "$nt" checkout -q FETCH_HEAD
(cd "$nt" && bun install --frozen-lockfile --ignore-scripts --filter @northtalk/cli)
for owner in atom-gate atom-chest; do
  echo "$owner"
  bun "$nt/tooling/cli/src/main.ts" lint --manifest "dist/example-manifests/$owner.talk-manifest.json" examples/manifests/shared.talk
done
```

Both Atoms use [shared.talk](shared.talk). The [message declaration](messages.json) tells NorthTalk that `open` reaches an Entity. The Script reads `the position of the target` because `me` is the Atom. The gate inherits `position` from `located` and passes silently. Only the chest gets this advice.

```text
examples/manifests/shared.talk:2:14: warning [unknown-property] The Host Manifest's receiver has no property position.
```

Advice still exits 0. Check the output for each owner. Strict mode describes the Components established by [world.edl](world.edl). It can flag valid named Element lookups or Components added during play. In default mode a registered Component can appear even when a particular Entity lacks it.

## Change completion in Cursor or VS Code

1. Install the [NorthTalk extension](https://github.com/odogono/odgn-talk/blob/e78046dfc8d16c372872d28a815fe5c066753aeb/tooling/vscode/README.md#install) from the pinned checkout. Run its full install and package steps there. Open the ECS repository root as the first workspace folder.
2. Set `northtalk.manifest` in workspace settings to `dist/example-manifests/entity-north.talk-manifest.json`. Run **NorthTalk: Restart Language Server**.
3. In [inspect.talk](inspect.talk), delete `position` from `the position of me`. Leave the cursor between the two spaces and run **Trigger Suggest**. The Entity owns this Script, so `me` offers the inherited `position`. Type `positon` to see the spelling warning.
4. Change `atom located { position { x: 5 } }` to `atom located { colour { name: "red" } }` in [world.edl](world.edl). Save and rerun the generation command. Restart the language server and repeat step 3 with the property blank. Completion now offers `colour` in place of `position`.
5. Restore both files and regenerate. For [shared.talk](shared.talk), switch the setting between `dist/example-manifests/atom-gate.talk-manifest.json` and `dist/example-manifests/atom-chest.talk-manifest.json`. Request completion before `of the target` for each owner.
