# odgn_ecs_talk

A [NorthTalk](https://github.com/odogono/odgn-talk) Host Adapter for an [`odgn_ecs`](../odgn_ecs) World built by [`OdgnEdl`](../odgn_ecs/EDL.md): the Elixir port of [`@odgn/ecs-talk`](../../ts/ecs-talk). Mix builds and tests it without Bun.

```sh
mix deps.get
mix test
```

```elixir
{:ok, talk} = OdgnEcsTalk.start(world, on_show: fn eid, text -> ... end)
:ok = OdgnEcsTalk.load_scripts(talk, &File.read!/1)
{:ok, pending} = OdgnEcsTalk.request(talk, eid, "look", [], now)
```

The caller drives it: it Pumps with `pump/2` inside its own transaction, as Mua's World process does ([Hero World ADR 0015](https://github.com/odogono/hero-world/blob/11d23159c8c2eb1efe4df7e713d2192ec3879844/docs/adr/0015-the-world-process-drives-northtalk-and-commits-once-per-step.md)). The World must define `OdgnEcsTalk.components/0` before its Build.

Before rebuilding, call `OdgnEcsTalk.close(talk)` from the process that started the adapter. This removes the World listener and closes the Group. The adapter stops only an owner it started itself.

## Generate Host Manifests

For file generation and read-only CI checks use [`ecs-talk manifest`](../../../impl/ts/ecs-talk-tools).

Use a Composition and the Host's definitions to check Script properties before opening a World. Each binding contains `owner`, entry-relative `src` and NorthTalk Manifest `json`. The caller handles file I/O. A shared Script has one binding per owner.

```elixir
{:ok, composition} = OdgnEdl.compose(source, path: "/game/world.edl")

{:ok, manifests} =
  OdgnEcsTalk.Manifests.generate(composition,
    components: catalogue.components,
    messages: [%{"name" => "open", "receivers" => ["entity"]}],
    strict: true,
    world_access: :read_only
  )
```

An Atom Script reads `the position of the target` in the declared Entity Handler. An Entity Script can read `the position of me`. Strict mode narrows the receiving Entity to composed Components and omits named Elements so NorthTalk can flag misspellings. This can also flag valid Element lookups. See the [shared mapping](../../../spec/manifests.md).

## Inspecting Scripts and Active Runs

Read through the Writer between Steps and Pumps. The World lists EDL declarations and their source paths. The adapter lists loaded Scripts and unfinished Runs separately.

```elixir
declarations = OdgnEdl.script_owners(world)
{:ok, loaded} = OdgnEcsTalk.inspect_scripts(talk, offset: 0, limit: 20)
{:ok, runs} = OdgnEcsTalk.inspect_active_runs(talk, limit: 20)
```

Each loaded Script has a full name and an Atom, Entity or Service owner. Each Active Run has its own ID, Script name, status and actual NorthTalk target. An Entity Receiver carries the same `%{id: id, lifetime: lifetime}` as World inspection, even when two Entities share one Atom. A Service Script carries its service name and a `nil` Receiver.

Both adapter reads default to offset 0 and limit 100. They return `{:error, :busy}` during execution or an open transaction or savepoint, and propagate Mnesia authority errors. The Group must support NorthTalk's `live-runs-v1`. No prior recording is needed. Reading leaves a suspended Run and its deadline intact.

## What Scripts get

- **Entity lifetime:** the Group remembers the first creation of every ID, including Entities created after startup. Automatic creation always gets a fresh ID while the Store stays open, even after deletion or rollback. If a creation rolls back without a Handle, the Group can accept an explicit import at that ID. Deletion holds queued and suspended work until rollback or commit. Rollback restores the same Handle and Script. Commit cancels outstanding work and makes the engine due now for Waiting inputs. Only a fresh Group can use a replacement explicitly imported at a retired ID. Rebuilding abandons all Waiting inputs, so revalidate external IDs before using them again.
- **Handles:** each component is a read-only property of an entity: its data, or Nothing. Floats reach Scripts as Decimals, and maps as ordered maps. A reference field (an `:eid` column, such as `location.in`) holds the Handle of the entity it names, or Nothing if that entity has none, so `the in of the location of x is y` compares Handles. Elements are the entities whose Location (`location.in` by default) is the entity, in id order, named by `meta.props.id` by default.
- **Message Path:** an unhandled message climbs the scripted atoms of the entity's Lineage, linearized: each base, rightmost first, then that base's own bases, with a shared ancestor after every atom built on it (`OdgnEcsTalk.MessagePath`). An atom that sits on several paths gets a Host Object for each, running a copy of its Script named `atom@path`.
- **`world`:**
  - `change`, `remove`, `moveTo` and `destroy` are Segment-bound Host Commands: each Segment is a Store savepoint, so a Segment that rolls back leaves no trace.
  - `destroy` deletes an entity and every component it has, so lookups and Elements no longer find it. It refuses one that a `:restrict` Reference names, such as the Location of something inside it. The Handle stays, reading as gone, so a rollback that brings the entity back finds it again.
  - `show` is a fire-and-forget Host Command that calls the `:on_show` option.
  - `find`, `resolve` (a bare id to its Handle) and `named` (an entity by Definition name) are lookups.
- **`clock`:** `now`, the Pump's Clock reading.
- **Timers** live in the engine. Add `&OdgnEcsTalk.Timers.capability/1` to `:capabilities` to give Scripts `timer`. `script_name/2` gives the name a Script's timers are scoped by.
- **Libraries:** `add_library/5` compiles a Library whose functions may call every Capability Scripts are granted, and any Capabilities named, with their caller's Grants.
- **Service Scripts:** `load_service_script/4` loads a Script that no Message Path reaches. Send to it with `request_service/5` and `decide_service/4`.

## How it differs from `@odgn/ecs-talk`

- **Read-only properties:** components can't be set as properties. Scripts change the World through `change`, `remove`, `moveTo` and `destroy`, so every write can roll back with its Segment (Hero World ADR 0015).
- **Handles made outside a Pump:** callbacks can't make Host Objects, so an entity made during play needs `handle/2` before a Script can reach it.
- **NorthTalk compatibility:** The adapters pin `@northtalk/ts` `0.20.0` and Hex `north_talk` `0.7.0`. `bun run check:northtalk` verifies that the npm `gitHead` matches the commit tagged `elixir-v0.7.0`. This revision provides Elixir Host Commands, Library declarations, Target Holds, Target retirement, Live Runs, causal-work cancellation by root, Group checkpoints (`save`/`restore`), and Group-wide `fuel_cap`.
- **Browser entry points (TypeScript only):** for browser bundles, see [`@odgn/ecs-talk`'s browser and lean entry point](../../ts/ecs-talk/README.md#browser-and-lean-entry-point) — `@odgn/ecs-talk` registers the full NorthTalk standard library automatically on import, while `@odgn/ecs-talk/lean` leaves standard library registration to the Host.
