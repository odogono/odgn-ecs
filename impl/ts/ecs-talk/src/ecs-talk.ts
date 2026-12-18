import {
  ScriptError,
  clockCapability,
  compileLibrary,
  defineCapability,
  defineObjectKind,
  list,
  newGroup,
  nothing,
  num,
  operationDeclarations,
  shape,
  type Call,
  type CapabilityDef,
  type Decided,
  type Grant,
  type Group,
  type HostObject,
  type Library,
  type Limits,
  type LiveRun,
  type ObjectKind,
  type PropDef,
  type PumpResult,
  type Report,
  type SegmentCoordinator,
  type Value
} from '@northtalk/ts';
import { defineComponent, s } from '@odgn/ecs/component';
import type { EngineOutcome, EnginePending } from '@odgn/ecs/engine';
import type { EntityIdentity, Inspection, Page } from '@odgn/ecs/inspect';
import { identity, page } from '@odgn/ecs/internal/inspect';
import {
  StoreError,
  deleteEntity,
  entities,
  entityGeneration,
  exists,
  get,
  put,
  query,
  release,
  remove as removeComponent,
  rollbackTo,
  savepoint,
  elements as storeElements,
  type Data,
  type Eid,
  type Store
} from '@odgn/ecs/store';
import type { Components } from '@odgn/ecs/types';
import type { World } from '@odgn/ecs/world';

import { linearize } from './message-path';
import { timerArgs } from './timers';
import { componentValue, fromScript, type EntityNative } from './values';

export type { EntityNative } from './values';

type NamedOwner = { kind: 'atom' | 'service'; name: string };
export type LoadedScript = {
  owner: NamedOwner | ({ kind: 'entity' } & EntityIdentity);
  script: string;
};
export type ActiveRun = {
  id: string;
  receiver: EntityIdentity | null;
  script: string;
  service: string | null;
  status: LiveRun['status'];
  target: [kind: string, id: string] | null;
};

export const ENTITY_KIND = 'entity';
export const ATOM_KIND = 'atom';

/** The native data behind an atom's, a copy's or a Service's Host Object */
export type AtomNative = { atom: string };

/**
 * The component the adapter needs the World to define, `location`, unless
 * the `location` option names another. As `OdgnEcsTalk.components/0`.
 */
export const location = defineComponent({
  id: 'location',
  playState: true,
  schema: { in: s.entityId() }
});

/** How much of the built-in `world` Capability is granted by default */
export type WorldAccess = 'full' | 'none' | 'read-only';

const WORLD_READ_OPS = ['find', 'named', 'resolve'] as const;

const WORLD_ACCESS_VALUES = new Set<string>(['full', 'read-only', 'none']);

/** A Script's Grants and Limits, beside the adapter's */
export type ScriptOptions = {
  grants?: Readonly<Record<string, Grant<unknown>>>;
  limits?: Partial<Limits>;
};

/** Options for loading a Host-managed Script with `loadScript` */
export type LoadScriptOptions = ScriptOptions & {
  owner?: HostObject;
};

/** One Host send entry accepted by `deliverBatch` */
export type BatchDelivery =
  | { args?: readonly Value[]; host?: unknown; message: string; to: Eid }
  | {
      args?: readonly Value[];
      host?: unknown;
      message: string;
      service: string;
    }
  | {
      args?: readonly Value[];
      host?: unknown;
      message: string;
      script: string;
    }
  | {
      args?: readonly Value[];
      host?: unknown;
      message: string;
      target: HostObject;
    }
  | {
      args?: readonly Value[];
      broadcast: true;
      host?: unknown;
      message: string;
    };

export type DeliverBatchOptions = {
  /** Called after each Pump; returns whether it queued more work */
  between?: () => boolean;
};

export type DeliverBatchResult = {
  ids: string[];
  nextDeadline: bigint | undefined;
};

export type EcsTalkOptions = ScriptOptions & {
  /**
   * Capabilities every Script is granted under their names, each made from
   * the started adapter, so their Operations may call `delivery`
   */
  capabilities?: readonly ((talk: EcsTalk) => CapabilityDef<void>)[];
  /** `[component, property]` holding an entity's Location */
  location?: readonly [string, string];
  /** The Group's name, `world` by default */
  name?: string;
  /** `[component, path]` naming an Element, `['meta', ['props', 'id']]` by default */
  naming?: readonly [string, readonly string[]];
  /** Called with each NorthTalk Report produced by adapter Pumps, reloads and rollbacks */
  onReport?: (report: Report) => void;
  /** Called for `show actor, text`, inside the caller's transaction */
  onShow?: (eid: Eid, text: string) => void;
  /** Built-in `world` Capability policy (`'full'` by default) */
  worldAccess?: WorldAccess;
};

/** What a Host sends a Delivery with; `host` is a term of its own */
export type SendOptions = { host?: unknown };

/** The Delivery a Capability call is part of (see `delivery`) */
export type DeliveryEntry = { host: unknown; receiver: Eid | undefined };

export type Outcome = EngineOutcome<Value>;
export type Pending = EnginePending<Value>;

type PendingState = {
  done?: Outcome;
  released: boolean;
};

const pendingStates = new WeakMap<Pending, PendingState>();

/** A Script that failed to load, with the path of its source */
export class ScriptLoadError extends Error {
  constructor(
    readonly path: string,
    override readonly cause: unknown
  ) {
    super(`${path}: ${cause instanceof Error ? cause.message : String(cause)}`);
    this.name = 'ScriptLoadError';
  }
}

const COST = { fuel: 1 };

// Each Segment is a savepoint inside the caller's transaction (Hero World ADR 0015)
const segmentSavepoint = (segmentId: string) =>
  `talk_${segmentId.replaceAll(/\W/g, '_')}`;

const samePath = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && a.every((atom, i) => atom === b[i]);
const ELEMENT_COST = { fuel: 2 };
const OK = { status: 'ok' } as const;

const failed = (error: unknown) => ({
  detail: error instanceof Error ? error.message : String(error),
  status: 'failed' as const
});

/** Runs a Store write, failing the Run with `invalid value` if it refuses */
const storeWrite = (fn: () => void) => {
  try {
    fn();
  } catch (error) {
    if (error instanceof StoreError) {
      throw new ScriptError('invalid value', error.message);
    }
    throw error;
  }
};

const fromReply = (value: Value): Outcome => ({ kind: 'replied', value });

const gone = (eid: Eid) =>
  new ScriptError(
    'object gone',
    `object gone: Entity ${eid} was replaced or deleted`
  );
const cancelled = (): Outcome => ({
  error: new ScriptError('object gone', 'Receiver was deleted'),
  kind: 'failed'
});

const fromRejection = (error: unknown): Outcome =>
  error instanceof ScriptError && error.reason === 'cancelled'
    ? cancelled()
    : error instanceof ScriptError && error.reason === 'unhandled'
      ? { kind: 'passed' }
      : { error, kind: 'failed' };

const fromDecided = (decided: Decided): Outcome => {
  switch (decided.verdict) {
    case 'allowed':
      return { kind: 'passed' };
    case 'vetoed':
      return { kind: 'vetoed', reason: decided.vetoes[0]?.reason };
    default:
      if (decided.undecided.some(u => u.outcome === 'cancelled')) {
        return cancelled();
      }
      return { error: decided, kind: 'failed' };
  }
};

const track = (delivery: string, settled: Promise<Outcome>): Pending => {
  const state: PendingState = { released: false };
  const pending = {
    delivery,
    settled: settled.then(outcome => {
      state.done = outcome;
      return outcome;
    })
  };
  pendingStates.set(pending, state);
  return pending;
};

/**
 * A NorthTalk Host Adapter for an `@odgn/ecs` World: one Script Group per
 * World, entities as Host Objects of the `entity` Object Kind, atoms with
 * Scripts on their Message Path, and the `world` and `clock` Capabilities.
 * The TypeScript twin of `odgn_ecs_talk` (Hero World ADR 0021): see its README.
 *
 * The caller drives it: `pump` with a Clock reading (epoch microseconds),
 * inside its own transaction. Every write goes through the World's Store, so
 * a Segment's writes are a Store savepoint that its rollback undoes.
 */
export const createEcsTalk = <TComponents extends Components>(
  world: World<TComponents>,
  options: EcsTalkOptions = {}
) => {
  const store: Store = world.store;
  const worldAccess: WorldAccess =
    options.worldAccess === undefined ? 'full' : options.worldAccess;
  if (!WORLD_ACCESS_VALUES.has(worldAccess)) {
    throw new RangeError(`Invalid worldAccess: ${String(worldAccess)}`);
  }
  const [locationName, locationField] = options.location ?? ['location', 'in'];
  const [namingName, namingPath] = options.naming ?? ['meta', ['props', 'id']];
  const onShow = options.onShow ?? (() => {});
  const onReport = options.onReport;

  const handles = new Map<Eid, HostObject<EntityNative>>();
  /** First creation seen by this Group, even before a Handle is requested */
  const generations = new Map<Eid, number | { retired: number }>();
  const atomObjects = new Map<string, HostObject<AtomNative>>();
  const atomSources = new Map<
    string,
    { options: ScriptOptions; source: string }
  >();
  /** Host Objects at a position on a Message Path, by the path from there */
  const positions = new Map<string, HostObject<AtomNative>>();
  /** The atom each copy of a Script was loaded for, by the copy's name */
  const copies = new Map<string, string>();
  const services = new Map<string, HostObject<AtomNative>>();
  const entityScripts = new Set<Eid>();
  const deliveries = new Map<string, DeliveryEntry>();

  const atomLineage = (atom: string) => world.getAtomLineage(atom);

  // -- Handles --------------------------------------------------------------

  const isCurrent = (eid: Eid) => {
    const gen = generations.get(eid);
    return (
      gen !== undefined &&
      exists(store, eid) &&
      entityGeneration(store, eid) === gen
    );
  };

  /** A callback's Handle: only one already made, of the same entity (not a replacement) */
  const existingHandle = (eid: Eid) => {
    const obj = handles.get(eid);
    return obj && isCurrent(eid) ? obj : undefined;
  };

  const requireCurrent = (eid: Eid) => {
    if (!isCurrent(eid)) {
      throw gone(eid);
    }
    return eid;
  };

  const live = (thing: HostObject<EntityNative>) =>
    requireCurrent(thing.native.eid);

  const write = (eid: Eid, name: string, data: Data) => {
    for (const column of store.components.get(name)?.columns ?? []) {
      const value = data?.[column.name];
      if (column.type === 'eid' && typeof value === 'number') {
        requireCurrent(value);
      }
    }
    storeWrite(() => put(store, eid, name, data));
  };

  // -- Elements -------------------------------------------------------------

  /** Entities whose Location is `eid`, in ID order, omitting gone Entities */
  const elementIds = (eid: Eid): Eid[] =>
    isCurrent(eid)
      ? storeElements(store, eid, {
          location: [locationName, locationField]
        }).filter(isCurrent)
      : [];

  /** An Element's name, from the naming field, or undefined */
  const elementName = (eid: Eid): unknown => {
    if (!isCurrent(eid) || !store.components.has(namingName)) {
      return undefined;
    }
    let value: unknown = get(store, eid, namingName);
    for (const key of namingPath) {
      value =
        value && typeof value === 'object'
          ? (value as Record<string, unknown>)[key]
          : undefined;
    }
    return value;
  };

  // -- The entity and atom Object Kinds -------------------------------------

  const props: Record<string, PropDef<EntityNative>> = {};
  for (const [name, component] of store.components) {
    props[name] = {
      get: o => {
        const { eid } = o.native;
        const data = isCurrent(eid) ? get(store, eid, name) : undefined;
        return data ? componentValue(component, data, existingHandle) : nothing;
      },
      getCost: COST
    };
  }

  /** Current Element IDs inside `eid` that belong to this Script Group (omits replaced containers/members) */
  const currentElementIds = (eid: Eid): Eid[] =>
    elementIds(eid).filter(id => handles.has(id));

  const elementAt = (eid: Eid, index: number): Value => {
    const ids = currentElementIds(eid);
    const member = index > 0 ? ids[index - 1] : ids.at(index);
    return (member !== undefined && existingHandle(member)?.value) || nothing;
  };

  const entityKind: ObjectKind<EntityNative> = defineObjectKind<EntityNative>({
    elements: {
      at: (o, index) => elementAt(o.native.eid, index),
      atCost: ELEMENT_COST,
      count: o => num(currentElementIds(o.native.eid).length),
      countCost: ELEMENT_COST,
      find: (o, name) => {
        const member = currentElementIds(o.native.eid).find(
          id => elementName(id) === name
        );
        return (
          (member !== undefined && existingHandle(member)?.value) || nothing
        );
      },
      findCost: ELEMENT_COST,
      // a literal Shape: the kind can't name itself before it exists
      shape: { k: 'object', kind: ENTITY_KIND }
    },
    name: ENTITY_KIND,
    parentKinds: [ATOM_KIND],
    props
  });

  const atomKind: ObjectKind<AtomNative> = defineObjectKind<AtomNative>({
    name: ATOM_KIND,
    parentKinds: [ATOM_KIND],
    props: {}
  });

  // -- Capabilities ---------------------------------------------------------

  const segment =
    (op: (store: Store, name: string) => void) =>
    (context: { segmentId: string }) => {
      try {
        op(store, segmentSavepoint(context.segmentId));
        return OK;
      } catch (error) {
        return failed(error);
      }
    };

  const segmentCoordinator: SegmentCoordinator = {
    begin: segment(savepoint),
    commit: segment(release),
    rollback: segment(rollbackTo)
  };

  const entity = shape.object(entityKind);

  const worldCapability = defineCapability(
    'world',
    {
      change: {
        args: [entity, shape.text, shape.any],
        command: true,
        cost: COST,
        do: (_call, thing, name, value) => {
          write(live(thing), name, fromScript(value, live) as Data);
          return nothing;
        },
        mode: 'immediate',
        segmentBound: true
      },
      // the Handle stays, reading as gone, so a rollback finds it again
      destroy: {
        args: [entity],
        command: true,
        cost: COST,
        do: (_call, thing) => {
          const eid = live(thing);
          storeWrite(() => deleteEntity(store, eid));
          return nothing;
        },
        mode: 'immediate',
        segmentBound: true
      },
      find: {
        args: [entity, shape.text],
        cost: COST,
        do: (_call, place, name) => {
          if (!store.components.has(name)) {
            throw new ScriptError('invalid value', `Unknown component ${name}`);
          }
          const found = currentElementIds(place.native.eid)
            .filter(eid => get(store, eid, name) !== undefined)
            .map(eid => existingHandle(eid)?.value)
            .filter(v => v !== undefined);
          return list(...found);
        },
        mode: 'immediate',
        result: shape.listOf(entity)
      },
      moveTo: {
        args: [entity, entity],
        command: true,
        cost: COST,
        do: (_call, thing, place) => {
          const eid = live(thing);
          write(eid, locationName, { [locationField]: live(place) });
          return nothing;
        },
        mode: 'immediate',
        segmentBound: true
      },
      named: {
        args: [shape.text],
        cost: COST,
        do: (_call, name) => {
          const [eid] = query(store, {
            where: [['edl_definition', 'name', name]]
          });
          return (eid !== undefined && existingHandle(eid)?.value) || nothing;
        },
        mode: 'immediate',
        result: shape.optional(entity)
      },
      remove: {
        args: [entity, shape.text],
        command: true,
        cost: COST,
        do: (_call, thing, name) => {
          const eid = live(thing);
          storeWrite(() => removeComponent(store, eid, name));
          return nothing;
        },
        mode: 'immediate',
        segmentBound: true
      },
      resolve: {
        args: [shape.number],
        cost: COST,
        do: (_call, id) => {
          const eid = Number(id);
          return (
            (Number.isInteger(eid) && existingHandle(eid)?.value) || nothing
          );
        },
        mode: 'immediate',
        result: shape.optional(entity)
      },
      show: {
        args: [entity, shape.text],
        command: true,
        cost: COST,
        fire: (_call, actor, line) => onShow(live(actor), line),
        mode: 'fire-and-forget',
        segmentBound: true
      }
    },
    { coordinator: () => segmentCoordinator }
  );

  /** `clock`'s `now` reads the Pump's Clock */
  const clock = clockCapability({ now: COST });

  const group: Group = newGroup({ name: options.name ?? 'world' });

  // filled in once the adapter exists, since each is made from it
  const hostCapabilities: CapabilityDef<void>[] = [];

  const defaultWorldGrant = (): Readonly<Record<string, Grant<unknown>>> => {
    switch (worldAccess) {
      case 'full':
        return { world: worldCapability.grant('all', undefined) };
      case 'read-only':
        return { world: worldCapability.grant(WORLD_READ_OPS, undefined) };
      case 'none':
        return {};
    }
  };

  const grants = (extra: ScriptOptions['grants']) => ({
    clock: clock.grant('all', undefined),
    ...defaultWorldGrant(),
    ...Object.fromEntries(
      hostCapabilities.map(c => [c.name, c.grant('all', undefined)])
    ),
    ...options.grants,
    ...extra
  });

  // -- Scripts --------------------------------------------------------------

  let reloadRevision = 0;
  const loadOwned = (
    name: string,
    owner: HostObject,
    source: string,
    scriptOptions: ScriptOptions = {}
  ) => {
    group.load({
      grants: grants(scriptOptions.grants),
      limits: { ...options.limits, ...scriptOptions.limits },
      name,
      owner,
      source
    });
    reloadRevision++;
  };

  const scriptedPath = (bases: readonly string[]) =>
    linearize(bases, atomLineage).filter(atom => atomObjects.has(atom));

  const atomPath = (atom: string) => scriptedPath(atomLineage(atom) ?? []);

  /**
   * The Host Object at the head of a path of scripted atoms. The atom's own
   * Object serves the path above the atom itself; any other position gets an
   * Object of its own, owning a copy of the atom's Script, `atom@path`.
   */
  const objectFor = (
    path: readonly string[]
  ): HostObject<AtomNative> | undefined => {
    const [atom, ...rest] = path;
    if (atom === undefined) {
      return undefined;
    }
    if (samePath(rest, atomPath(atom))) {
      return atomObjects.get(atom);
    }
    const key = path.join(' ');
    const existing = positions.get(key);
    if (existing) {
      return existing;
    }
    const loaded = atomSources.get(atom)!;
    const obj = group.object(
      atomKind,
      `${atom} (${key})`,
      { atom },
      { parent: objectFor(rest) }
    );
    const script = `${atom}@${key}`;
    loadOwned(script, obj, loaded.source, loaded.options);
    positions.set(key, obj);
    copies.set(script, atom);
    return obj;
  };

  const parentOfEntity = (eid: Eid) =>
    objectFor(scriptedPath(world.getEntityLineage(eid)));

  /** The Handle of an entity, made the first time it is asked for */
  const handle = (eid: Eid): HostObject<EntityNative> => {
    requireCurrent(eid);
    const existing = handles.get(eid);
    if (existing) {
      return existing;
    }
    const obj = group.object(
      entityKind,
      String(eid),
      { eid },
      { parent: parentOfEntity(eid) }
    );
    handles.set(eid, obj);
    return obj;
  };

  // The Store has already restored generations when a rollback is observed.
  // The held set therefore needs no separate savepoint stack.
  const held = new Set<Eid>();
  let wake = false;
  const finish = () => {
    for (const eid of held) {
      const obj = handles.get(eid)!;
      // Cancel first so retirement's owner Stop cannot discard pending replies.
      group.cancelTarget(obj);
      group.retireTarget(obj);
      // Cancellation is queued. The old Run can still be visible until a Pump.
      const generation = generations.get(eid);
      if (typeof generation === 'number') {
        generations.set(eid, { retired: generation });
      }
      handles.delete(eid);
      entityScripts.delete(eid);
      wake ||= deliveries.size > 0;
    }
    held.clear();
  };
  const reconcile = (outer: boolean) => {
    // A backend delete may cascade to any number of other Receivers.
    const present = new Set(entities(store));
    for (const [eid, obj] of handles) {
      if (
        present.has(eid) &&
        generations.get(eid) === entityGeneration(store, eid)
      ) {
        if (held.delete(eid)) {
          group.releaseTarget(obj);
          wake ||= deliveries.size > 0;
        }
      } else if (!held.has(eid)) {
        group.holdTarget(obj);
        held.add(eid);
      }
    }
    if (outer) {
      finish();
    }
  };
  const remember = (eid: Eid) => {
    if (!generations.has(eid)) {
      generations.set(eid, entityGeneration(store, eid));
    }
  };
  /** @deprecated The Store retires deleted Handles automatically at commit. */
  const dropHandle = (_eid: Eid) => {};

  // Every path, after the set of scripted atoms changes
  const relink = () => {
    for (const [atom, obj] of atomObjects) {
      group.setParent(obj, objectFor(atomPath(atom)));
    }
    for (const [key, obj] of new Map(positions)) {
      group.setParent(obj, objectFor(key.split(' ').slice(1)));
    }
    for (const [eid, obj] of handles) {
      if (isCurrent(eid)) {
        group.setParent(obj, parentOfEntity(eid));
      }
    }
  };

  /** Loads a Script owned by an atom; entities built from it climb to it */
  const loadAtomScript = (
    atom: string,
    source: string,
    scriptOptions: ScriptOptions = {}
  ) => {
    if (atomLineage(atom) === undefined) {
      throw new Error(`No such atom: ${atom}`);
    }
    if (atomObjects.has(atom)) {
      throw new Error(`Atom ${atom} already has a Script`);
    }
    const obj = group.object(atomKind, atom, { atom });
    atomObjects.set(atom, obj);
    try {
      loadOwned(atom, obj, source, scriptOptions);
    } catch (error) {
      atomObjects.delete(atom);
      group.dispose(obj);
      throw error;
    }
    atomSources.set(atom, { options: scriptOptions, source });
    relink();
  };

  /** Loads a Script owned by an entity's Handle */
  const loadEntityScript = (
    eid: Eid,
    source: string,
    scriptOptions: ScriptOptions = {}
  ) => {
    loadOwned(`entity:${eid}`, handle(eid), source, scriptOptions);
    entityScripts.add(eid);
  };

  /**
   * Loads a Service Script: one owned by a Host Object of its own, so no
   * entity's Message Path reaches it. Send to it with `requestService` and
   * `decideService`.
   */
  const loadServiceScript = (
    service: string,
    source: string,
    scriptOptions: ScriptOptions = {}
  ) => {
    if (services.has(service)) {
      throw new Error(`Service ${service} already has a Script`);
    }
    // A Script that fails to load keeps its Object for the next try: an
    // Object's id can't be reused, even once it is disposed
    const id = `service:${service}`;
    const obj =
      (group.objectById(ATOM_KIND, id) as HostObject<AtomNative> | undefined) ??
      group.object(atomKind, id, { atom: service });
    loadOwned(id, obj, source, scriptOptions);
    services.set(service, obj);
  };

  const isEntityObject = (obj: HostObject): obj is HostObject<EntityNative> =>
    obj.kind === entityKind;

  /**
   * Loads a named Script owned by an optional custom Host Object, or with no
   * owner at all, applying the adapter's `worldAccess`, default Grants and limits.
   */
  const loadScript = (
    name: string,
    source: string,
    scriptOptions: LoadScriptOptions = {}
  ) => {
    const { owner } = scriptOptions;
    if (owner && isEntityObject(owner)) {
      live(owner);
    }
    group.load({
      grants: grants(scriptOptions.grants),
      limits: { ...options.limits, ...scriptOptions.limits },
      name,
      ...(owner !== undefined ? { owner } : {}),
      source
    });
    reloadRevision++;
  };

  /**
   * Loads a Service Script, or replaces its code if it is loaded already,
   * keeping its Host Object. A Script that fails to load is left as it was.
   */
  const putServiceScript = (
    service: string,
    source: string,
    scriptOptions: ScriptOptions = {}
  ) => {
    if (!services.has(service)) {
      loadServiceScript(service, source, scriptOptions);
      return;
    }
    observeReports(
      group.script(`service:${service}`)!.reload(source, 'reset variables')
    );
    reloadRevision++;
  };

  /**
   * Loads the Script of every atom and entity whose EDL declares one,
   * reading each source with `read`, a function of its path. Stops at the
   * first that fails, throwing a `ScriptLoadError` naming its path.
   */
  const loadScripts = (
    read: (path: string) => string,
    scriptOptions: ScriptOptions = {}
  ) => {
    for (const owner of world.getScriptOwners()) {
      try {
        const source = read(owner.src);
        if (owner.kind === 'atom') {
          loadAtomScript(owner.name, source, scriptOptions);
        } else {
          loadEntityScript(owner.eid, source, scriptOptions);
        }
      } catch (error) {
        throw new ScriptLoadError(owner.src, error);
      }
    }
  };

  /**
   * Compiles a Library and adds it to the Group, for Scripts loaded after
   * it. Its functions may call every Capability Scripts are granted, with
   * their caller's Grants, and those in `capabilities`, which Scripts must be
   * granted under their names.
   */
  const addLibrary = (
    name: string,
    source: string,
    imports: readonly Library[] = [],
    capabilities: readonly CapabilityDef<void>[] = []
  ): Library => {
    const includeWorld =
      worldAccess !== 'none' || options.grants?.world !== undefined;
    const library = compileLibrary(
      { name, source, version: '1' },
      imports,
      operationDeclarations([
        ...(includeWorld ? [worldCapability] : []),
        clock,
        ...hostCapabilities,
        ...capabilities
      ] as CapabilityDef<unknown>[])
    );
    group.addLibrary(library);
    reloadRevision++;
    return library;
  };

  /**
   * Whether a Script sits on an entity's Message Path, or the entity owns
   * one, so that sending it a message can be answered
   */
  const isScripted = (eid: Eid) =>
    isCurrent(eid) &&
    (entityScripts.has(eid) ||
      scriptedPath(world.getEntityLineage(eid)).length > 0);

  /**
   * The name a Script's timers and the like are scoped by: the Script's own,
   * or, for a copy of an atom's Script (`atom@path`), the atom's
   */
  const scriptName = (script: string) => copies.get(script) ?? script;

  // Never create a Handle here. Doing so could load a Script copy.
  const handleIdentity = (id: Eid) => {
    const gen = generations.get(id);
    if (gen === undefined || (typeof gen === 'number' && !handles.has(id))) {
      return null;
    }
    return identity(store, id, typeof gen === 'number' ? gen : gen.retired);
  };

  /** Scripts loaded through this adapter, including distinct Message Path copies. */
  const inspectScripts = (options: Page = {}): Inspection<LoadedScript[]> => {
    if (store.transactions.busy) {
      return { status: 'busy' };
    }
    const { limit, offset } = page(options);
    const owners = new Map<string, Eid | NamedOwner>();
    for (const name of atomObjects.keys()) {
      owners.set(name, { kind: 'atom', name });
    }
    for (const [script, name] of copies) {
      owners.set(script, { kind: 'atom', name });
    }
    for (const name of services.keys()) {
      owners.set(`service:${name}`, { kind: 'service', name });
    }
    for (const id of entityScripts) {
      owners.set(`entity:${id}`, id);
    }
    const scripts = [...owners.keys()].sort().slice(offset, offset + limit);
    return {
      status: 'ok',
      value: scripts.map(script => {
        const owner = owners.get(script)!;
        if (typeof owner !== 'number') {
          return { owner, script };
        }
        const entity = handleIdentity(owner);
        if (!entity) {
          throw new Error(`Missing Handle for Script ${script}`);
        }
        return { owner: { kind: 'entity', ...entity }, script };
      })
    };
  };

  /** Unfinished Runs in NorthTalk order, including those already suspended. */
  const inspectActiveRuns = (options: Page = {}): Inspection<ActiveRun[]> => {
    if (store.transactions.busy) {
      return { status: 'busy' };
    }
    const { limit, offset } = page(options);
    const runs = group.liveRuns().slice(offset, offset + limit);
    return {
      status: 'ok',
      value: runs.map(({ id, script, status, target }) => {
        const eid = target?.[0] === ENTITY_KIND ? Number(target[1]) : null;
        const name = script.slice('service:'.length);
        return {
          id,
          receiver:
            eid !== null && String(eid) === target?.[1]
              ? handleIdentity(eid)
              : null,
          script,
          service:
            script.startsWith('service:') && services.has(name) ? name : null,
          status,
          target: target ?? null
        };
      })
    };
  };

  // -- Sending --------------------------------------------------------------

  let stepRoots: Set<string> | undefined;

  const beginStep = () => {
    stepRoots = new Set();
  };

  const commitStep = () => {
    stepRoots = undefined;
  };

  const rollbackStep = (): { nextDeadline: bigint | undefined } | undefined => {
    const roots = stepRoots;
    stepRoots = undefined;
    if (!roots || roots.size === 0) {
      return undefined;
    }
    const ids = [...roots];
    const result = group.cancelCausalWork(ids);
    observeReports(result.reports);
    for (const id of ids) {
      deliveries.delete(id);
    }
    return { nextDeadline: result.nextDeadline };
  };

  const note = (id: string, receiver: Eid | undefined, send: SendOptions) => {
    deliveries.set(id, { host: send.host, receiver });
    stepRoots?.add(id);
  };

  // A Delivery is done with once its causal work has ended
  const forgetEnded = (reports: readonly Report[]) => {
    for (const report of reports) {
      if (
        report.kind === 'causal work' &&
        report.liveRuns === 0 &&
        report.queuedMessages === 0
      ) {
        deliveries.delete(report.rootDelivery);
        stepRoots?.delete(report.rootDelivery);
      }
    }
  };

  const observeReports = (reports: readonly Report[]) => {
    forgetEnded(reports);
    if (onReport) {
      for (const report of reports) {
        onReport(report);
      }
    }
  };

  /** Pumps the Group once, with the Clock at `now` (epoch microseconds) */
  const pump = (now: bigint): PumpResult => {
    // Exclusive manual pumping with Fuel Slices disabled; per-Run limits stay active
    wake = false;
    return store.transactions.duringExecution(() => {
      const result = group.pump(now, { fuelSlice: 0 });
      observeReports(result.reports);
      return result;
    });
  };

  /**
   * Pumps the Group with the Clock at `now` until it is idle: no Run is
   * sliced, and `between`, called after each Pump, sent no more work.
   * Returns when NorthTalk next needs pumping, or undefined.
   */
  const pumpUntilIdle = (
    now: bigint,
    pumpOptions: { between?: () => boolean } = {}
  ): bigint | undefined => {
    const between = pumpOptions.between ?? (() => false);
    for (;;) {
      const result = pump(now);
      const more = between();
      if (result.state !== 'sliced' && !more && !wake) {
        return result.nextDeadline;
      }
    }
  };

  const serviceObject = (service: string) => {
    const obj = services.get(service);
    if (!obj) {
      throw new Error(`No Service Script named ${service}`);
    }
    return obj;
  };

  // The Request is noted before its first Pump, so its Run can find it
  const sendRequest = (
    to: HostObject,
    receiver: Eid | undefined,
    message: string,
    args: readonly Value[],
    now: bigint,
    send: SendOptions
  ): Pending => {
    const requested = group.request(to, { args: [...args], name: message });
    note(requested.id, receiver, send);
    const pending = track(
      requested.id,
      requested.result.then(fromReply, fromRejection)
    );
    pump(now);
    return pending;
  };

  const sendDecision = (
    to: HostObject,
    receiver: Eid | undefined,
    message: string,
    args: readonly Value[],
    send: SendOptions
  ): Pending => {
    const deciding = group.decide(to, { args: [...args], name: message });
    note(deciding.id, receiver, send);
    return track(
      deciding.id,
      deciding.decided.then(fromDecided, fromRejection)
    );
  };

  /** Delivers a message to an entity. Returns its delivery id */
  const deliver = (
    eid: Eid,
    message: string,
    args: readonly Value[] = [],
    send: SendOptions = {}
  ) => {
    const id = group.deliver(handle(eid), { args: [...args], name: message });
    note(id, eid, send);
    return id;
  };

  /** Broadcasts a message to every listening Script in the Group */
  const broadcast = (
    message: string,
    args: readonly Value[] = [],
    send: SendOptions = {}
  ) => {
    const id = group.broadcast({ args: [...args], name: message });
    note(id, undefined, send);
    return id;
  };

  /** Delivers a message to a Service Script without waiting for a reply */
  const deliverService = (
    service: string,
    message: string,
    args: readonly Value[] = [],
    send: SendOptions = {}
  ) => {
    const id = group.deliver(serviceObject(service), {
      args: [...args],
      name: message
    });
    note(id, undefined, send);
    return id;
  };

  const scriptHandle = (script: string) => {
    const found = group.script(script);
    if (!found) {
      throw new Error(`No Script named ${script}`);
    }
    return found;
  };

  /** Delivers a message directly to a named Script */
  const deliverScript = (
    script: string,
    message: string,
    args: readonly Value[] = [],
    send: SendOptions = {}
  ) => {
    const id = scriptHandle(script).deliver({ args: [...args], name: message });
    note(id, undefined, send);
    return id;
  };

  const requireGroupObject = (target: HostObject) => {
    if (group.objectById(target.kind.name, target.id) !== target) {
      throw new Error(
        `${target.kind.name} ${target.id} does not belong to Group ${group.name}`
      );
    }
    return target;
  };

  /** Delivers a message to a Host Object (such as a custom Host Object or Handle) */
  const deliverTo = (
    target: HostObject,
    message: string,
    args: readonly Value[] = [],
    send: SendOptions = {}
  ) => {
    requireGroupObject(target);
    const receiver = isEntityObject(target) ? live(target) : undefined;
    const id = group.deliver(target, { args: [...args], name: message });
    note(id, receiver, send);
    return id;
  };

  /**
   * Validates every target in `items` before enqueueing any item, enqueues all
   * Host sends in caller order, and Pumps synchronously until idle.
   */
  const deliverBatch = (
    items: readonly BatchDelivery[],
    now: bigint,
    batchOptions: DeliverBatchOptions = {}
  ): DeliverBatchResult => {
    // Resolve and validate every target first so a bad item never half-enqueues
    const resolved = items.map(item => {
      const args = [...(item.args ?? [])];
      const send: SendOptions =
        item.host === undefined ? {} : { host: item.host };
      if ('broadcast' in item) {
        if (!item.broadcast) {
          throw new RangeError(
            'Invalid batch delivery: broadcast must be true'
          );
        }
        return () => broadcast(item.message, args, send);
      }
      if ('to' in item) {
        const obj = handle(item.to);
        const eid = item.to;
        return () => {
          const id = group.deliver(obj, { args, name: item.message });
          note(id, eid, send);
          return id;
        };
      }
      if ('service' in item) {
        const obj = serviceObject(item.service);
        return () => {
          const id = group.deliver(obj, { args, name: item.message });
          note(id, undefined, send);
          return id;
        };
      }
      if ('script' in item) {
        const target = scriptHandle(item.script);
        return () => {
          const id = target.deliver({ args, name: item.message });
          note(id, undefined, send);
          return id;
        };
      }
      requireGroupObject(item.target);
      const receiver = isEntityObject(item.target)
        ? live(item.target)
        : undefined;
      return () => {
        const id = group.deliver(item.target, { args, name: item.message });
        note(id, receiver, send);
        return id;
      };
    });

    const ids = resolved.map(enqueue => enqueue());
    const nextDeadline = pumpUntilIdle(now, batchOptions);
    return { ids, nextDeadline };
  };

  /** Sends a Request to an entity and Pumps once at `now` */
  const request = (
    eid: Eid,
    message: string,
    args: readonly Value[],
    now: bigint,
    send: SendOptions = {}
  ) => sendRequest(handle(eid), eid, message, args, now, send);

  /** Asks an entity's Message Path by a Decision */
  const decide = (
    eid: Eid,
    message: string,
    args: readonly Value[] = [],
    send: SendOptions = {}
  ) => sendDecision(handle(eid), eid, message, args, send);

  /** A Request to a Service Script, Pumped once at `now` */
  const requestService = (
    service: string,
    message: string,
    args: readonly Value[],
    now: bigint,
    send: SendOptions = {}
  ) => sendRequest(serviceObject(service), undefined, message, args, now, send);

  /** A Decision asked of a Service Script */
  const decideService = (
    service: string,
    message: string,
    args: readonly Value[] = [],
    send: SendOptions = {}
  ) => sendDecision(serviceObject(service), undefined, message, args, send);

  /**
   * The Delivery whose work a Capability call is part of, or undefined for
   * one the adapter didn't send or has forgotten. `receiver` is undefined for
   * a Service Script, and `host` is what it was sent with.
   */
  const delivery = (call: Pick<Call<unknown>, 'delivery'>) =>
    call.delivery === undefined ? undefined : deliveries.get(call.delivery);

  const talk = {
    abandon,
    addLibrary,
    atomKind,
    beginStep,
    broadcast,
    commitStep,
    decide,
    decideService,
    deliver,
    deliverBatch,
    deliverScript,
    deliverService,
    deliverTo,
    delivery,
    dropHandle,
    elementIds,
    elementName,
    entityKind,
    group,
    handle,
    inspectActiveRuns,
    inspectScripts,
    isScripted,
    loadAtomScript,
    loadEntityScript,
    loadScript,
    loadScripts,
    loadServiceScript,
    needsPump: () => wake,
    outcome,
    pump,
    pumpUntilIdle,
    putServiceScript,
    get reloadRevision() {
      return reloadRevision;
    },
    request,
    requestService,
    requireCurrent,
    rollbackStep,
    scriptName,
    segmentCoordinator,
    timerArgs,
    worldAccess,
    worldCapability
  };

  for (const make of options.capabilities ?? []) {
    hostCapabilities.push(make(talk as EcsTalk));
  }

  store.transactions.observeEntities(group, {
    committed: finish,
    created: remember,
    reconcile,
    restored(eid, previous) {
      // Only a Handle can outlive a creation undone by this rollback.
      const first = generations.get(eid);
      if (typeof first === 'number' && first > previous && !handles.has(eid)) {
        generations.delete(eid);
      }
    }
  });
  for (const eid of query(store)) {
    remember(eid);
    handle(eid);
  }

  return talk;
};

/** The adapter `createEcsTalk` returns */
export type EcsTalk = ReturnType<typeof createEcsTalk>;

/**
 * The outcome of a Request or Decision as the Group stands now, without
 * Pumping. Once it is anything but `waiting`, the adapter is done with it,
 * and asking again is an error. NorthTalk settles its promise as the Pump
 * answers it, so this waits only for that to be seen.
 */
export const outcome = async (pending: Pending): Promise<Outcome> => {
  const state = pendingStates.get(pending);
  if (!state || state.released) {
    throw new Error(`Delivery ${pending.delivery} has been released`);
  }
  // the promise chain `track` built settles within a few microtasks
  for (let i = 0; i < 4 && !state.done; i++) {
    await Promise.resolve();
  }
  if (!state.done) {
    return { kind: 'waiting' };
  }
  state.released = true;
  return state.done;
};

/**
 * Gives up on a Request or Decision still waiting, so the adapter holds
 * nothing for it. Its Run carries on unless its Script is replaced.
 */
export const abandon = (pending: Pending) => {
  const state = pendingStates.get(pending);
  if (state) {
    state.released = true;
  }
};

export { storeElements as elements };
