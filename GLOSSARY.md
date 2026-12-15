# ODGN ECS

An entity-component store on SQLite, in TypeScript and Elixir, with EDL to describe a World, a NorthTalk Host Adapter and an engine. These terms came from [Hero World's glossary](https://github.com/odogono/hero-world/blob/11d23159c8c2eb1efe4df7e713d2192ec3879844/GLOSSARY.md). Terms that belong to a game, such as Player, Account or Verb, stay there.

## The store

**World**:
The complete, persistent state an application keeps in the store: its entities and their components, in one SQLite database. It has one writer at a time.
_Avoid_: store, database (for the concept), scene

**Entity**:
A thing that exists in a World and carries components. It is nothing but its id.
_Avoid_: object, instance

**Component Definition**:
The named schema for one kind of component. Its name is its identity.
_Avoid_: cdef, CDef, def (outside EDL syntax), component type

**Component**:
One entity's data for one Component Definition.
_Avoid_: attribute, property bag

**Reference**:
A component property whose value is another entity, such as a Location. Deleting that entity restricts, nullifies or cascades, as the column says.
_Avoid_: link, pointer, foreign key (for the concept)

**Change set**:
The components added, changed and removed since it was last taken, recorded by the connection and never kept in the World.
_Avoid_: diff, patch, events

**System**:
Logic that runs at its own interval over every entity matching its query. The caller supplies the time, and when each System last ran is kept in the World.
_Avoid_: processor, handler

**Event**:
An entity that the TypeScript Event helpers consume once, possibly at a scheduled World time. It is TypeScript-only.
_Avoid_: signal, message (for this)

**Frame**:
One fixed-length advance of World time in the TypeScript free-running loop, running every due Frame System and ending in one commit. It is never a name for a Step.
_Avoid_: tick, update

## EDL

**EDL**:
The Entity Definition Language, the text format a World is described in.
_Avoid_: schema file, level file

**Atom**:
A named template of components that entities and other atoms extend. It is never itself an entity, and only atoms can be extended.
_Avoid_: prototype, class, archetype, recipe

**Lineage**:
The ordered list of atoms an entity or atom was built from, kept after building.
_Avoid_: ancestry, extends chain

**Definition name**:
The name an entity was given in the EDL, which ties it to that definition for as long as it exists. Entities made during play have none.
_Avoid_: id, key, slug

**Play state**:
Components that play changes, such as whether a door is open. A Migration changes them only where play has left them as the EDL last set them.
_Avoid_: runtime data, dynamic components

**Migration**:
Bringing an existing World up to date with a changed EDL while keeping what play has done to it.
_Avoid_: rebuild, reset, sync

**Build**:
The first Migration of a World: from empty to what the EDL describes.
_Avoid_: execute, load (for EDL)

## Scripts and the engine

**Host**:
A program that runs a World and any Scripts it uses, such as Hero World's server or a browser Worker. It drives the clock and decides when Steps run.
_Avoid_: runtime, backend

**Engine adapter**

The optional connection between the engine and a Script runtime. It sends Deliveries, reports outcomes and deadlines, and decodes timer arguments. The NorthTalk Host Adapter implements this interface.

**Script**:
NorthTalk code attached to an atom or entity that decides how it behaves.
_Avoid_: behaviour (for the code), handler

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

**Step**:
One input to the World, such as a Delivery, a due timer or a run of a System, and the Script work it causes, ending in one commit.
_Avoid_: tick, transaction, turn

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
