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

The engine stores timers. Pass `capabilities: [timerCapability(world.store)]` to give Scripts the timer Capability. Import `timerCapability`, `scheduleScriptTimer` and `timerArgs` from `@odgn/ecs-talk` for NorthTalk Values.

## How it differs from `odgn_ecs_talk`

- **Outcomes are async:** NorthTalk's TypeScript Core settles a Request's promise when the Pump answers it, so `outcome(pending)` returns a promise. It still never Pumps.
- **Errors throw:** a Script that fails to load throws, and `loadScripts` throws a `ScriptLoadError` naming its path.
- **NorthTalk pin:** `@northtalk/ts` is an exact version, published from the commit every `mix.exs` pins. `bun run check:northtalk` checks that in CI.
