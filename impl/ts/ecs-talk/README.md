# @odgn/ecs-talk

A [NorthTalk](https://github.com/odogono/odgn-talk) Host Adapter for an [`@odgn/ecs`](https://github.com/odogono/odgn-ecs/tree/main/impl/ts/ecs) World: the TypeScript twin of [`odgn_ecs_talk`](https://github.com/odogono/odgn-ecs/tree/main/impl/elixir/odgn_ecs_talk). Its tests follow `odgn_ecs_talk`'s, case for case.

```ts
const talk = createEcsTalk(world, { onShow: (eid, text) => ... });
talk.loadScripts(path => readFileSync(path, 'utf8'));
const pending = talk.request(eid, 'look', [], now);
talk.pumpUntilIdle(now);
const result = await outcome(pending);
```

The caller drives it: it Pumps with `pump(now)` or `pumpUntilIdle(now)` inside its own transaction, with the Clock as epoch microseconds. The World must define `location` (exported here) before its Build.

## Generate Host Manifests

For file generation and read-only CI checks use [`ecs-talk manifest`](../../../impl/ts/ecs-talk-tools).

Use a Composition and the Host's definitions to check Script properties before opening a World. Each binding contains `owner`, entry-relative `src` and NorthTalk Manifest `json`. The caller handles file I/O. A shared Script has one binding per owner.

```ts
import { generateManifests } from '@odgn/ecs-talk/lean';
import { composeEDL } from '@odgn/ecs/edl';

const composition = composeEDL(source, { path: '/game/world.edl' });
const { manifests, diagnostics } = generateManifests(composition, {
  components: catalogue.components,
  messages: [{ name: 'open', receivers: ['entity'] }],
  strict: true,
  worldAccess: 'read-only'
});
```

An Atom Script reads `the position of the target` in the declared Entity Handler. An Entity Script can read `the position of me`. Strict mode narrows the receiving Entity to composed Components and omits named Elements so NorthTalk can flag misspellings. This can also flag valid Element lookups. See the [shared mapping](../../../spec/manifests.md).

## Inspecting Scripts and Active Runs

Read through the Writer between Steps and Pumps. These three views answer different questions.

```ts
const declarations = world.getScriptOwners();
const loaded = talk.inspectScripts({ offset: 0, limit: 20 });
const runs = talk.inspectActiveRuns({ limit: 20 });
if (runs.status === 'ok') {
  for (const { id, script, status, receiver, service } of runs.value) {
    console.log(id, script, status, receiver, service);
  }
}
```

EDL declarations have source paths. Each `LoadedScript` gives a full Script name and an Atom, Entity or Service owner. Each `ActiveRun` gives the full Script name, Run ID, status and actual NorthTalk target. An Entity Receiver carries the same `{ id, lifetime }` as World inspection, including when a nested send reaches a different Entity through a shared Atom. A Service Script carries its service name and a null Receiver.

Both adapter methods return detached pages, defaulting to offset 0 and limit 100. They return `{ status: 'busy' }` during execution or an open transaction or savepoint. No prior recording is needed. Reading leaves a suspended Run and its deadline intact.

## What Scripts get

The same as from `odgn_ecs_talk`:

- **Entity lifetime:** the Group remembers the first creation of every ID, including Entities created after startup. Automatic creation always gets a fresh ID while the Store stays open, even after deletion or rollback. If a creation rolls back without a Handle, the Group can accept an explicit import at that ID. Deletion holds queued and suspended work until rollback or commit. Rollback restores the same Handle and Script. Commit cancels outstanding work and makes the engine due now for Waiting inputs. Only a fresh Group can use a replacement explicitly imported at a retired ID. Rebuilding abandons all Waiting inputs, so revalidate external IDs before using them again.
- **Handles:** each component is a read-only property of an entity: its data, or Nothing. Floats reach Scripts as Decimals. A reference field (an `eid` column) holds the Handle of the entity it names, or Nothing. Elements are the entities whose Location (`location.in` by default) is the entity, in id order, named by `meta.props.id` by default.
- **Message Path:** an unhandled message climbs the scripted atoms of the entity's Lineage, linearized (`linearize`). An atom on several paths gets a Host Object for each, running a copy of its Script named `atom@path`.
- **`world`:** `change`, `remove`, `moveTo` and `destroy` are Segment-bound Host Commands, each Segment a Store savepoint. `destroy` deletes an entity and every component it has, refusing one that a `restrict` Reference names; its Handle stays, reading as gone, so a rollback finds it again. `show` calls the `onShow` option. `find`, `resolve` and `named` are lookups.
- **`clock`:** `now`, the Pump's Clock reading.
- **Libraries, Service Scripts, Deliveries:** `addLibrary`, `loadServiceScript`, `putServiceScript`, `requestService` and `decideService`, and the `host` send option that a Capability reads back with `delivery(call)`.

The engine stores timers. Pass `capabilities: [timerCapability(world.store)]` to give Scripts the timer Capability. Import `timerCapability`, `scheduleScriptTimer` and `timerArgs` from `@odgn/ecs-talk` (or `@odgn/ecs-talk/lean`) for NorthTalk Values.

## Browser and lean entry point

Both `@odgn/ecs-talk` and `@odgn/ecs-talk/lean` run in browsers and server runtimes with `@odgn/ecs`'s pure-memory backend or `@odgn/ecs-sqlite`:

- **`@odgn/ecs-talk/lean`** exports the exact same adapter API while importing exclusively from `@northtalk/ts/lean` with zero stdlib registration side effects. Use it in browser bundles where you want to omit unused NorthTalk stdlib libraries or register only the `@northtalk/ts/stdlib/*` libraries your Scripts need via `registerStdlib`.
- **`@odgn/ecs-talk`** imports `@northtalk/ts` to register NorthTalk's full stdlib on load, preserving backwards compatibility for callers that expect stdlib libraries to be available automatically.

## How it differs from `odgn_ecs_talk`

- **Outcomes are async:** NorthTalk's TypeScript Core settles a Request's promise when the Pump answers it, so `outcome(pending)` returns a promise. It still never Pumps.
- **Errors throw:** a Script that fails to load throws, and `loadScripts` throws a `ScriptLoadError` naming its path.
- **External-source checkpoints and lean entry point:** `save({ sources: 'external' })` / `scriptSources` on `restoreEcsTalk` and the `@odgn/ecs-talk/lean` subpath are TypeScript-only extensions (listed in [`spec/README.md`](../../../spec/README.md#language-specific-extensions)).
- **Trace:** Pass `trace: line => …` when creating an adapter to receive each NorthTalk Trace line from its new Group.
- **NorthTalk compatibility:** The adapters pin `@northtalk/ts` `0.20.0` and Hex `north_talk` `0.7.0`. `bun run check:northtalk` verifies that the npm `gitHead` matches the commit tagged `elixir-v0.7.0`.
