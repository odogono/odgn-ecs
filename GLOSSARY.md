# ODGN ECS

An entity-component store in TypeScript and Elixir, with EDL to describe a World, a NorthTalk Host Adapter and an engine. These terms came from [Hero World's glossary](https://github.com/odogono/hero-world/blob/11d23159c8c2eb1efe4df7e713d2192ec3879844/GLOSSARY.md). Terms that belong to a game, such as Player, Account or Verb, stay there.

## The store

**World**:
The state a **Host** manages as a unit, including **Entities**, **Components**, **Component Definitions**, **Host data** and execution state such as **World time** and timers. A World has one **Writer** at a time.
_Avoid_: store, database (for the concept), scene

**Empty World**

A **World** whose current committed state matches that of a newly created **World** apart from its **World ID**. A declared **Host collection** or a custom SQL table counts as state even when it holds no records.
_Avoid_: unused World, World without Entities

**World ID**

The stable identity of one **World**, shared by all its **Replicas** and preserved through a **Restore**.
_Avoid_: file path, node name

**Restore**

Resuming the same **World** from a saved state with its original **World ID** and fresh **Writer** authority.
_Avoid_: Fork, Migration

**Fork**

An independent **World** created from another World's committed state. It has its own **World ID** and retains the original **Entity** IDs.
_Avoid_: Replica, Restore

**Writer**

The part of a **Host** authorised to commit changes to a **World** and answer queries about its current state.
_Avoid_: Owner, primary database

**Writer generation**

The number identifying a **Writer**'s period of authority over a **World**. It advances each time that authority changes hands.
_Avoid_: World time, World ID

**Placement**

The **Host**'s mapping from a **World ID** to the target serving that **World**'s active **Writer**. A Placement tells the Host where to send requests; it does not grant Writer authority.
_Avoid_: shard, lease, Writer authority

**Router**

The **Host**-controlled lookup that resolves a **World ID** through its **Placement** and dispatches requests to that **World**'s **Writer**.
_Avoid_: cluster registry, load balancer

**Replica**

A copy of a **World** kept up to date for recovery. Holding a Replica does not make a **Host** the **Writer**.
_Avoid_: backup, independent World

**Store**

The operations a **Host** uses to query and change a **World**.
_Avoid_: World, storage backend

**Storage backend**

What holds a **World**'s state and carries out the **Store**'s operations on it, after the Store has checked them. It determines whether that state persists after closing.
_Avoid_: World, engine adapter

**Host data**

Application data the **Host** keeps in a **World** alongside its **Entities** and **Components**. It participates in the same commits and rollbacks.
_Avoid_: temporary Host state, Change set

**Host collection**

A named set of **Host data** records in one **World**. Each collection has one key type.
_Avoid_: Component Definition, table

**World file**

A portable representation of a **World** at a committed point in its history.
_Avoid_: World, storage backend

**Entity**:
A thing that exists in a **World** and carries **Components**. Two Entities can have the same **Entity ID** at different times.
_Avoid_: object, instance

**Entity ID**

The number that identifies one **Entity** in a **World** for the lifetime of that Entity. The number alone cannot establish that an Entity is the same one a **Host** saw before reopening the **Store**.
_Avoid_: Handle, Definition name

**Entity lifetime**

The period from an **Entity**'s creation until its deletion commits or its creation rolls back. A replacement with the same **Entity ID** has a distinct lifetime.
_Avoid_: Entity ID, Writer generation

**Allocation floor**

The minimum **Entity ID** counter held by an open **Store**, so future automatic creations allocate strictly higher IDs without creating Entities or changing the **World file** format.
_Avoid_: high-water mark, ID ceiling

**Component Definition**:
The named schema for one kind of component. Its name is its identity.
_Avoid_: cdef, CDef, def (outside EDL syntax), component type

**Component catalogue**:
A file listing all the **Component Definitions** a **Host** supplies before **EDL** adds or revises definitions. Authors can use it to check EDL without running the Host.
_Avoid_: manifest, schema file, World file

**Component**:
One entity's data for one Component Definition.
_Avoid_: attribute, property bag

**Reference**:
A **Component** property that refers to an **Entity**, outgoing from the holder and incoming to the target (for example, the holder's **Location**). Its deletion rule can prevent the target's deletion, clear the Reference or delete the holder.
_Avoid_: link, pointer, foreign key (for the concept)

**Pending write**

A change visible in the **World** that the **Host** has yet to apply to the **Store**, such as removing a **Component** or deleting an **Entity**. It is TypeScript-only.
_Avoid_: Change set, uncommitted transaction

**Change set**:
The **Components** added, changed and removed since the last Change set was taken. It is temporary and belongs to the **Store**.
_Avoid_: diff, patch, events

**Recording**

A temporary, bounded history of **System** executions (including failed attempts) and committed **Component** changes. Each recorder tracks changes independently of the **Store**'s **Change set** and keeps its history readable after the **Host** detaches it.
_Avoid_: Change set, World file, replay

**Query subscription**

An independent **Store** view over a fixed query and optional projected **Components** that observes committed changes without touching the **Change set**.
_Avoid_: live query, view, watcher, stream

**Query delta**

The coalesced entries that entered, changed, reordered or left a **Query subscription** between two pulls.
_Avoid_: Change set, diff, patch

**System**:
Logic that runs at its own interval over every **Entity** matching its query. The caller supplies the time for the **System schedule**.
_Avoid_: processor, handler

**System schedule**

The timing information that determines when a **System** is due. The **Store** keeps the System's last run time in the **World**, using the arming time until the System first runs.
_Avoid_: execution history

**Event**:
An entity that the TypeScript Event helpers consume once, possibly at a scheduled World time. It is TypeScript-only.
_Avoid_: signal, message (for this)

**Frame**:
One fixed-length advance of **World time** in the TypeScript free-running loop. The advance and the **World** changes made by all due Frame Systems commit together or roll back together.
_Avoid_: Step, tick, update

## EDL

**EDL**:
The Entity Definition Language, the text format a World is described in.
_Avoid_: schema file, level file

**EDL project**:
A set of **EDL** entry points that share include roots and an optional **Component catalogue**. Each entry point describes a **World** independently.
_Avoid_: workspace, World

**Atom**:
A named template of components that entities and other atoms extend. It is never itself an entity, and only atoms can be extended.
_Avoid_: prototype, class, archetype, recipe

**Lineage**:
The ordered list of atoms an entity or atom was built from, kept after building.
_Avoid_: ancestry, extends chain

**Definition name**:
The name the **EDL** gives an **Entity**, which a **Migration** remembers even after play deletes the Entity. An Entity created during play has no Definition name, even if it reuses a named Entity's id.
_Avoid_: id, key, slug

**Override**:
An explicit change in **EDL** to a single **Entity** identified by its **Definition name**. The original declaration and the Override describe the same Entity.
_Avoid_: redeclaration, Atom extension

**Composition**:
Combining **EDL** declarations and **Overrides** into one description of a **World** that a **Host** can inspect before a **Build** or **Migration**.
_Avoid_: Build, Migration

**Provenance**:
The source history of a **Component** or property in a **Composition**, including empty blocks, earlier assignments and the **References** that contributed to the value.
_Avoid_: Lineage, Change set

**Comparison**:
The differences between two **Compositions** in their **Entities**, **Atoms**, **Component Definitions**, **Lineage** and **Provenance**, distinguishing changes in value from changes in origin. Differences between **Component catalogues** are reported separately, and changes made during play need a **Preflight**.
_Avoid_: diff, Change set, Preflight

**Play state**:
Components that play changes, such as whether a door is open. A Migration changes them only where play has left them as the EDL last set them.
_Avoid_: runtime data, dynamic components

**Migration**:
Bringing an existing World up to date with a changed EDL while keeping what play has done to it.
_Avoid_: rebuild, reset, sync

**Reload**:
A development-time change to a running **World** that applies revised **EDL**, **Scripts** or both together while preserving compatible **Play state** and **Active Runs**.
_Avoid_: Migration, Restore, restart

**Preflight**:
A read-only assessment of whether a proposed **Reload** can safely apply to the current **World** and its **Active Runs**.
_Avoid_: Migration dry run, Composition

**Reload session**:
The development context in which a **Host** tracks the authored sources and **Scripts** in use by one running **World** across successive **Reloads**.
_Avoid_: Script Group, gameplay session

**Authored baseline**:
The last effective values and **Component** presence supplied by **EDL** for an **Entity**, independent of subsequent changes during play.
_Avoid_: live values, initial values

**Reload plan**:
An immutable description of the changes **Preflight** found safe for one candidate in a **Reload session**.
_Avoid_: Migration plan, Change set

**Build**:
The first Migration of a World: from empty to what the EDL describes.
_Avoid_: execute, load (for EDL)

## Scripts and the engine

**Host**:
A program that runs one or more **Worlds** and their **Scripts**, such as Hero World's server or a browser Worker. It drives the clock and decides when **Steps** run.
_Avoid_: runtime, backend

**Engine adapter**

The optional connection between the engine and a Script runtime. It sends Deliveries, reports outcomes and deadlines, and decodes timer arguments. The NorthTalk Host Adapter implements this interface.

**Script**:
NorthTalk code loaded into a **Script Group**, owned by an **Atom**, an **Entity**, a **Service Script**, a custom Host Object, or no owner at all.
_Avoid_: behaviour (for the code), handler

**Loaded Script**:
A **Script** the adapter has loaded into a **Script Group**. It can have zero or more **Active Runs**. Each copy on a **Message Path** has its own name.

**Script owner**:
In EDL, the **Atom** or **Entity** that declares a Script. On a **Loaded Script**, the `owner` field identifies the Atom, Entity or named Service the adapter loaded it for. An Atom's copies share that Script owner. See **Owner** for the Host Object that represents the Atom inside a Script.

**Host Manifest**:
A description of the objects, messages and operations a **Host** makes available to a kind of **Script**. NorthTalk tooling uses it to check and complete Script source.

**Owner Kind**:
The kind of Host Object that `me` denotes in a **Script**. In an **Atom** Script it describes the **Owner**, even when the **Receiver** is an **Entity**.

**Script Group**:
The **Scripts** a **Host** runs together under NorthTalk, with their shared clock, queued messages and **Runs**.
_Avoid_: World, engine

**Service Script**:
A named Script that belongs to no entity, which a Host loads for the whole World.
_Avoid_: built-in, system script

**Location**:
The entity another entity is in, as the adapter's `location` component says.
_Avoid_: parent, container (as a relation)

**Elements**:
The entities whose Location is a given entity.
_Avoid_: contents, children

**Handle**:
The Host Object that stands for one entity inside a Script Group.
_Avoid_: proxy, wrapper

**Owner**:
The Host Object an atom's Script owns; `me` in that Script. It stands for the atom, never an entity.
_Avoid_: me (when you mean the entity), self

**Receiver**:
The entity a message was delivered to; `the target` in every Script on its Message Path.
_Avoid_: me, sender

**Message Path**:
The route an unhandled message climbs, from an entity through the atoms in its Lineage that have Scripts, linearized rightmost first with a shared ancestor after every atom built on it.
_Avoid_: inheritance chain, delegation

**Delivery**:
One message handed to an entity's Message Path, or to a Service Script, from outside Scripts, together with the Script work it causes.
_Avoid_: dispatch, event

**Request**:
A Delivery that waits for a reply. A Decision is one asked before an action, which may Veto it.
_Avoid_: query, call

**Veto**:
A refusal, given in answer to a Decision, that stops the action.
_Avoid_: block, cancel

**Run**:
One Script's handling of one Delivery. It may wait past the Step it began in.
_Avoid_: invocation, execution

**Active Run**

A **Run** that has started and has yet to finish, including time spent suspended. For a Run in an **Atom**'s **Script**, the target is the **Receiver** and the **Owner** stands for the Atom.
_Avoid_: active Owner, loaded Script, Waiting input

**Segment**:
The part of a **Run** from its start or resumption until it next suspends or ends. Its changes to the **World** can roll back without undoing earlier work in the same **Step**.
_Avoid_: Step, Run

**Step**:
One input to the **World**, such as a **Delivery**, a due timer or a run of a **System**, together with the **Script** work it causes. Its changes to the **World** commit together or roll back together.
_Avoid_: tick, transaction, turn

**Idempotency key**

An optional identifier the **Host** gives a **Step** to recognise a retry within the same **World**.
_Avoid_: Waiting input, World time

**Step receipt**

The record that a **Step** with an **Idempotency key** committed. It includes the original **World time** and any result the **Host** chose to retain.
_Avoid_: Change set, Script reply

**Host Step**

A Step whose input is a function the Host supplies. The function can work directly with the World and can send Deliveries if an adapter is present.

**Host timer**

A timer the Host handles through a function registered for its script name. The Host decides when to remove it.

**World time**:
The World's clock, in milliseconds, which the Host moves on. Timers and Systems count against it, never the wall clock.
_Avoid_: game time, wall-clock time

**Waiting input**:
A Request whose Run had not ended when its Step committed. It is kept in the World, so a restarted Host can tell its actor it was abandoned.
_Avoid_: pending command, queue entry

**Host send**

One targeted message or broadcast call submitted by a **Host** into a **Script Group**. A broadcast counts as one Host send even when it fans out to multiple **Deliveries**.
_Avoid_: Delivery (for a broadcast call), event

**Run budget**

A shared limit on fuel and **Host sends** enforced across a **Host**-controlled sequence of **Runs**.
_Avoid_: execution budget, reaction budget, event budget

**Pending call**

A suspending **Host** **Capability** call in progress, which the **Host** must settle before resuming a restored **Script Group**.
_Avoid_: Waiting input, queued message

**Group snapshot**

The opaque bytes NorthTalk produces when saving a **Script Group**'s Scripts, variables, **Active Runs**, **Pending calls** and Host Object references.
_Avoid_: World file, World snapshot

**Adapter checkpoint**

A versioned payload pairing a **Group snapshot** with the NorthTalk adapter's own metadata (**World ID**, **Entity lifetime** bindings and retirements, **Allocation floor**, and loaded Script metadata) so a **Host** can restore a **Script Group** independently of the **World file** format.
_Avoid_: World snapshot, save file
