import {
  HostError,
  ScriptError,
  clockCapability,
  codeIdentity,
  compileLibrary,
  defineCapability,
  defineObjectKind,
  list,
  newGroup,
  nothing,
  num,
  operationDeclarations,
  restore as restoreGroup,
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
  type PendingCall,
  type PropDef,
  type PumpResult,
  type Report,
  type RestoreOptions,
  type RestoreResult,
  type SaveOptions,
  type ScriptCodeRequest,
  type ScriptSources,
  type SegmentCoordinator,
  type Settlement,
  type TsGroup,
  type Value
} from '@northtalk/ts/lean';
import { defineComponent, s } from '@odgn/ecs/component';
import type { EngineOutcome, EnginePending } from '@odgn/ecs/engine';
import type { EntityIdentity, Inspection, Page } from '@odgn/ecs/inspect';
import { identity, page } from '@odgn/ecs/internal/inspect';
import type { ScriptBatch, ScriptEdit } from '@odgn/ecs/reload';
import {
  StoreError,
  advanceEntityIdFloor,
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
  worldId,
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

/** Shared Run budget limits for `withBudget` and `deliverBatch` */
export type RunBudgetLimits = {
  /** Group-wide fuel cap across all Pumps in the budgeted scope (>= 1) */
  fuel?: number;
  /** Maximum number of Host sends (targeted sends + broadcast calls) (>= 0) */
  hostSends?: number;
};

export type RunBudgetFaultReason =
  | 'budget_fuel_exhausted'
  | 'budget_host_sends_exhausted'
  | 'dropped'
  | 'effect_failed'
  | 'errored'
  | 'host_error'
  | 'limit_fault'
  | 'stop';

export type RunBudgetErrorDetails = {
  delivery?: string;
  detail?: string;
  fuelUsed: number;
  messageName?: string;
  reason: RunBudgetFaultReason;
  recentSends: readonly string[];
  script?: string;
  scriptsRan: readonly string[];
};

/** Structured error thrown when budgeted Script execution faults or exhausts its Run budget */
export class RunBudgetError extends Error {
  readonly delivery: string | undefined;
  readonly detail: string | undefined;
  readonly fuelUsed: number;
  readonly messageName: string | undefined;
  readonly reason: RunBudgetFaultReason;
  readonly recentSends: readonly string[];
  readonly script: string | undefined;
  readonly scriptsRan: readonly string[];

  constructor(details: RunBudgetErrorDetails) {
    const parts: string[] = [details.reason];
    if (details.script) {
      parts.push(`script=${details.script}`);
    }
    if (details.delivery) {
      parts.push(`delivery=${details.delivery}`);
    }
    if (details.detail) {
      parts.push(details.detail);
    }
    super(`Run budget fault (${parts.join(', ')})`);
    this.name = 'RunBudgetError';
    this.reason = details.reason;
    this.script = details.script;
    this.delivery = details.delivery;
    this.messageName = details.messageName;
    this.detail = details.detail;
    this.scriptsRan = [...details.scriptsRan];
    this.recentSends = [...details.recentSends];
    this.fuelUsed = details.fuelUsed;
  }
}

export type DeliverBatchOptions = {
  /** Called after each Pump; returns whether it queued more work */
  between?: () => boolean;
  /** Optional shared Run budget for this batch */
  budget?: RunBudgetLimits;
};

export type DeliverBatchResult = {
  ids: string[];
  nextDeadline: bigint | undefined;
};

/** Metadata saved for one loaded Script in an adapter checkpoint */
export type CheckpointScriptMeta = {
  atomCopy?: string;
  owner:
    | { kind: 'atom'; name: string }
    | { kind: 'entity'; savedEid: Eid }
    | { kind: 'service'; name: string }
    | { kind: 'custom'; objectId: string; objectKind: string }
    | { kind: 'none' };
  sourceIdentity: string;
};

/** Versioned adapter checkpoint returned by `talk.save` and accepted by `restoreEcsTalk` */
export type EcsTalkCheckpoint = {
  allocationFloor: Eid;
  atoms: string[];
  boundEntities: Eid[];
  group: Uint8Array;
  handles: Record<string, string>;
  positions: Record<string, string>;
  retiredEntities: Eid[];
  scripts: Record<string, CheckpointScriptMeta>;
  services: string[];
  sources: 'embedded' | 'external';
  version: 1;
  worldId: string;
};

export type SaveCheckpointOptions = SaveOptions;

export type RestoreAtomSource =
  string | { options?: ScriptOptions; source: string };

export type RestoreEcsTalkOptions = EcsTalkOptions & {
  /** Allow discarding Runs, abandoning calls or dropping messages (default `false`) */
  allowLoss?: boolean;
  /** Optional Atom sources for post-restore `atom@path` copy creation */
  atomSources?: Readonly<Record<string, RestoreAtomSource>>;
  /** Keep mailboxes when reloading changed Scripts under `'reload changed'` */
  keepMailbox?: boolean;
  /** Compiled Libraries used by the saved Group */
  libraries?: readonly Library[];
  /** Remap saved Entity IDs into a rebuilt World (`undefined` if removed) */
  mapEntity?: (savedEid: Eid) => Eid | undefined;
  /** Additional custom Object Kinds used by saved Host Objects */
  objectKinds?: readonly ObjectKind<unknown>[];
  /** Mismatch handling policy (default `'reject'`) */
  onMismatch?: RestoreOptions['onMismatch'];
  /** Fallback resolver for non-`entity` / non-`atom` Host Objects */
  resolve?: (kind: string, id: string) => { native: unknown } | undefined;
  /** Candidate replacement sources for embedded restores, keyed by full Script name */
  scripts?: Readonly<Record<string, string>>;
  /** TS-only external Script source resolver for `sources: 'external'` checkpoints */
  scriptSources?: (request: ScriptCodeRequest) => ScriptSources | undefined;
};

export type RestoreEcsTalkResult = RestoreResult & {
  talk: EcsTalk;
};

export type { PendingCall, Settlement };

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
  /** Receives NorthTalk Trace lines from a newly created Group. */
  trace?: (line: string) => void;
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
const buildEcsTalk = <TComponents extends Components>(
  world: World<TComponents>,
  options: EcsTalkOptions,
  restoreConfig?: {
    checkpoint: EcsTalkCheckpoint;
    options: RestoreEcsTalkOptions;
  }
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
  /** Reverse lookup from NorthTalk `entity` Host Object ID to current Entity ID */
  const objectIdToEid = new Map<string, Eid>();
  /** Every NorthTalk `entity` Host Object ID already claimed (live or disposed) */
  const occupiedEntityObjectIds = new Set<string>();
  let nextSyntheticObjectId = 1;
  /** First creation seen by this Group, even before a Handle is requested */
  const generations = new Map<Eid, number | { retired: number }>();
  let allocationFloor = 0;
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
  /** Entity-owned Scripts: current Entity ID -> full Script name (e.g. `entity:42`) */
  const entityScripts = new Map<Eid, string>();
  /** Metadata for every loaded Script, used by `save` / `restore` */
  const scriptMeta = new Map<string, CheckpointScriptMeta>();
  const deliveries = new Map<string, DeliveryEntry>();
  const deliveryMessages = new Map<string, string>();
  const unsettledPending = new Set<string>();
  let inPump = 0;
  let activeSegments = 0;
  let latchedStopReason: string | undefined;

  type PendingBudgetFault = {
    detail?: string;
    messageName?: string;
    reason: RunBudgetFaultReason;
  };

  type ActiveBudget = {
    fuel: number | undefined;
    fuelUsed: number;
    hostSends: number | undefined;
    hostSendsUsed: number;
    lastMessage: string | undefined;
    parent: ActiveBudget | undefined;
    pendingFault: PendingBudgetFault | undefined;
    recentSends: string[];
    roots: Set<string>;
    scriptsRan: string[];
    scriptsRanSet: Set<string>;
  };

  let activeBudget: ActiveBudget | undefined;

  const validateBudgetLimits = (limits: RunBudgetLimits) => {
    if (
      limits.fuel !== undefined &&
      (!Number.isSafeInteger(limits.fuel) || limits.fuel < 1)
    ) {
      throw new RangeError(
        `Invalid Run budget fuel limit: ${String(limits.fuel)} (must be a positive safe integer)`
      );
    }
    if (
      limits.hostSends !== undefined &&
      (!Number.isSafeInteger(limits.hostSends) || limits.hostSends < 0)
    ) {
      throw new RangeError(
        `Invalid Run budget hostSends limit: ${String(limits.hostSends)} (must be a non-negative safe integer)`
      );
    }
  };

  const budgetFuelCap = (budget: ActiveBudget): number | undefined => {
    let cap: number | undefined;
    let cur: ActiveBudget | undefined = budget;
    while (cur) {
      if (cur.fuel !== undefined) {
        const rem = cur.fuel - cur.fuelUsed;
        cap = cap === undefined ? rem : Math.min(cap, rem);
      }
      cur = cur.parent;
    }
    return cap;
  };

  const recordBudgetFuel = (budget: ActiveBudget, used: number) => {
    let cur: ActiveBudget | undefined = budget;
    while (cur) {
      cur.fuelUsed += used;
      cur = cur.parent;
    }
  };

  const recordBudgetScript = (budget: ActiveBudget, script: string) => {
    let cur: ActiveBudget | undefined = budget;
    while (cur) {
      if (!cur.scriptsRanSet.has(script)) {
        cur.scriptsRanSet.add(script);
        cur.scriptsRan.push(script);
      }
      cur = cur.parent;
    }
  };

  const recordBudgetRoot = (budget: ActiveBudget, id: string) => {
    let cur: ActiveBudget | undefined = budget;
    while (cur) {
      cur.roots.add(id);
      cur = cur.parent;
    }
  };

  const makeBudgetError = (
    budget: ActiveBudget,
    reason: RunBudgetFaultReason,
    extra: {
      delivery?: string;
      detail?: string;
      messageName?: string;
      script?: string;
    } = {}
  ) =>
    new RunBudgetError({
      delivery: extra.delivery,
      detail: extra.detail,
      fuelUsed: budget.fuelUsed,
      messageName:
        extra.messageName ??
        (extra.delivery !== undefined
          ? deliveryMessages.get(extra.delivery)
          : undefined) ??
        budget.lastMessage,
      reason,
      recentSends: budget.recentSends,
      script: extra.script,
      scriptsRan: budget.scriptsRan
    });

  const chargeHostSends = (
    count: number,
    labels: readonly string[],
    lastMessage: string | undefined
  ) => {
    if (!activeBudget) {
      return;
    }
    // Check every enclosing budget before mutating any of them
    let cur: ActiveBudget | undefined = activeBudget;
    while (cur) {
      if (
        cur.hostSends !== undefined &&
        cur.hostSendsUsed + count > cur.hostSends
      ) {
        const detail = `hostSends limit ${cur.hostSends} exceeded (${cur.hostSendsUsed} + ${count})`;
        const fault: PendingBudgetFault = {
          detail,
          messageName: lastMessage,
          reason: 'budget_host_sends_exhausted'
        };
        activeBudget.pendingFault = fault;
        const err = makeBudgetError(activeBudget, fault.reason, {
          detail: fault.detail,
          messageName: fault.messageName
        });
        stop(err.reason);
        throw err;
      }
      cur = cur.parent;
    }
    cur = activeBudget;
    while (cur) {
      cur.hostSendsUsed += count;
      if (lastMessage !== undefined) {
        cur.lastMessage = lastMessage;
      }
      for (const label of labels) {
        cur.recentSends.push(label);
      }
      cur = cur.parent;
    }
  };

  const observeReportsSafe = (reports: readonly Report[]): unknown => {
    forgetEnded(reports);
    if (!onReport) {
      return undefined;
    }
    let firstError: unknown;
    for (const report of reports) {
      try {
        onReport(report);
      } catch (error) {
        if (firstError === undefined) {
          firstError = error;
        }
      }
    }
    return firstError;
  };

  const collectReportRoots = (
    budget: ActiveBudget,
    reports: readonly Report[]
  ) => {
    for (const report of reports) {
      if ('rootDelivery' in report && typeof report.rootDelivery === 'string') {
        recordBudgetRoot(budget, report.rootDelivery);
      }
      if ('delivery' in report && typeof report.delivery === 'string') {
        recordBudgetRoot(budget, report.delivery);
      }
      if ('broadcast' in report && typeof report.broadcast === 'string') {
        recordBudgetRoot(budget, report.broadcast);
      }
    }
  };

  const unwindBudgetSegments = (budget: ActiveBudget) => {
    if (activeSegments > 0) {
      const ids = new Set<string>(budget.roots);
      for (const id of deliveries.keys()) {
        ids.add(id);
      }
      if (ids.size > 0) {
        const listIds = [...ids];
        const cancelResult = group.cancelCausalWork(listIds);
        observeReportsSafe(cancelResult.reports);
        for (const id of listIds) {
          deliveries.delete(id);
          deliveryMessages.delete(id);
        }
      }
    }
  };

  const inspectBudgetFault = (
    budget: ActiveBudget,
    reports: readonly Report[]
  ): RunBudgetError | undefined => {
    for (const report of reports) {
      if ('script' in report && typeof report.script === 'string') {
        recordBudgetScript(budget, report.script);
      }
    }
    for (const report of reports) {
      if (report.kind === 'run end') {
        const msgName =
          (report.delivery !== undefined
            ? deliveryMessages.get(report.delivery)
            : undefined) ?? report.handler;
        switch (report.outcome) {
          case 'errored':
            return makeBudgetError(budget, 'errored', {
              delivery: report.delivery,
              detail: report.error?.message,
              messageName: msgName,
              script: report.script
            });
          case 'limit fault':
            return makeBudgetError(budget, 'limit_fault', {
              delivery: report.delivery,
              detail: report.limit,
              messageName: msgName,
              script: report.script
            });
          case 'effect failed':
            return makeBudgetError(budget, 'effect_failed', {
              delivery: report.delivery,
              detail: report.effect?.detail,
              messageName: msgName,
              script: report.script
            });
          case 'dropped':
            return makeBudgetError(budget, 'dropped', {
              delivery: report.delivery,
              messageName: msgName,
              script: report.script
            });
          default:
            break;
        }
      } else if (report.kind === 'effect failure') {
        return makeBudgetError(budget, 'effect_failed', {
          detail: report.detail,
          script: report.script
        });
      } else if (report.kind === 'host error') {
        return makeBudgetError(budget, 'host_error', {
          delivery: report.delivery,
          detail: report.detail ?? report.code
        });
      } else if (report.kind === 'stop' && report.reason !== 'reload') {
        return makeBudgetError(budget, 'stop', {
          detail: report.reason,
          script: report.script
        });
      }
    }
    return undefined;
  };

  /**
   * Executes `fn` under a shared Run budget (`fuel`, `hostSends`). All Pumps
   * and Host sends (including re-entrant Capability sends) share this budget,
   * and any Run fault or budget exhaustion unwinds preempted Segments, latches
   * the adapter stopped, and throws `RunBudgetError`.
   */
  const withBudget = <T>(limits: RunBudgetLimits, fn: () => T): T => {
    assertNotStopped('withBudget');
    validateBudgetLimits(limits);
    const prev = activeBudget;
    const budget: ActiveBudget = {
      fuel: limits.fuel,
      fuelUsed: 0,
      hostSends: limits.hostSends,
      hostSendsUsed: 0,
      lastMessage: undefined,
      parent: prev,
      pendingFault: undefined,
      recentSends: [],
      roots: new Set(),
      scriptsRan: [],
      scriptsRanSet: new Set()
    };
    activeBudget = budget;
    try {
      return fn();
    } finally {
      activeBudget = prev;
    }
  };

  const noteFloor = (eid: Eid) => {
    if (eid > allocationFloor) {
      allocationFloor = eid;
    }
  };

  const recordScriptMeta = (
    name: string,
    owner: CheckpointScriptMeta['owner'],
    source: string,
    atomCopy?: string
  ) => {
    scriptMeta.set(name, {
      ...(atomCopy !== undefined ? { atomCopy } : {}),
      owner,
      sourceIdentity: codeIdentity('script', name, source)
    });
  };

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
    (op: (store: Store, name: string) => void, delta: 1 | -1) =>
    (context: { segmentId: string }) => {
      try {
        op(store, segmentSavepoint(context.segmentId));
        activeSegments = Math.max(0, activeSegments + delta);
        return OK;
      } catch (error) {
        return failed(error);
      }
    };

  const segmentCoordinator: SegmentCoordinator = {
    begin: segment(savepoint, 1),
    commit: segment(release, -1),
    rollback: segment(rollbackTo, -1)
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

  let group!: TsGroup;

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
  let reloadAttemptId: string | undefined;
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
    const loaded = atomSources.get(atom);
    if (!loaded) {
      throw new Error(
        `Missing source for Atom ${atom} needed to create Message Path copy ${atom}@${key}; supply atomSources on restore`
      );
    }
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
    recordScriptMeta(script, { kind: 'atom', name: atom }, loaded.source, atom);
    return obj;
  };

  const parentOfEntity = (eid: Eid) =>
    objectFor(scriptedPath(world.getEntityLineage(eid)));

  const allocateEntityObjectId = (eid: Eid): string => {
    const preferred = String(eid);
    if (
      !occupiedEntityObjectIds.has(preferred) &&
      group.objectById(ENTITY_KIND, preferred) === undefined
    ) {
      occupiedEntityObjectIds.add(preferred);
      return preferred;
    }
    for (;;) {
      const candidate = `e:${eid}:${nextSyntheticObjectId++}`;
      if (
        !occupiedEntityObjectIds.has(candidate) &&
        group.objectById(ENTITY_KIND, candidate) === undefined
      ) {
        occupiedEntityObjectIds.add(candidate);
        return candidate;
      }
    }
  };

  /** The Handle of an entity, made the first time it is asked for */
  const handle = (eid: Eid): HostObject<EntityNative> => {
    requireCurrent(eid);
    const existing = handles.get(eid);
    if (existing) {
      return existing;
    }
    const objectId = allocateEntityObjectId(eid);
    const obj = group.object(
      entityKind,
      objectId,
      { eid },
      { parent: parentOfEntity(eid) }
    );
    handles.set(eid, obj);
    objectIdToEid.set(objectId, eid);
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
      const ownedScript = entityScripts.get(eid);
      if (ownedScript) {
        scriptMeta.delete(ownedScript);
        entityScripts.delete(eid);
      }
      wake ||= deliveries.size > 0;
    }
    held.clear();
    // Retire any Handle-less bound Entities whose deletion just committed
    for (const [eid, gen] of generations) {
      if (
        typeof gen === 'number' &&
        (!exists(store, eid) || entityGeneration(store, eid) !== gen)
      ) {
        generations.set(eid, { retired: gen });
        const ownedScript = entityScripts.get(eid);
        if (ownedScript) {
          scriptMeta.delete(ownedScript);
          entityScripts.delete(eid);
        }
      }
    }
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
    noteFloor(eid);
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
    recordScriptMeta(atom, { kind: 'atom', name: atom }, source);
    relink();
  };

  /** Loads a Script owned by an entity's Handle */
  const loadEntityScript = (
    eid: Eid,
    source: string,
    scriptOptions: ScriptOptions = {}
  ) => {
    const name = `entity:${eid}`;
    loadOwned(name, handle(eid), source, scriptOptions);
    entityScripts.set(eid, name);
    recordScriptMeta(name, { kind: 'entity', savedEid: eid }, source);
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
    recordScriptMeta(id, { kind: 'service', name: service }, source);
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
    recordScriptMeta(
      name,
      owner === undefined
        ? { kind: 'none' }
        : isEntityObject(owner)
          ? { kind: 'entity', savedEid: owner.native.eid }
          : {
              kind: 'custom',
              objectId: owner.id,
              objectKind: owner.kind.name
            },
      source
    );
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
    const id = `service:${service}`;
    observeReports(group.script(id)!.reload(source, 'reset variables'));
    recordScriptMeta(id, { kind: 'service', name: service }, source);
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
    for (const [id, script] of entityScripts) {
      owners.set(script, id);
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
        const mappedEid =
          target?.[0] === ENTITY_KIND
            ? (objectIdToEid.get(target[1]) ??
              (String(Number(target[1])) === target[1]
                ? Number(target[1])
                : null))
            : null;
        const name = script.slice('service:'.length);
        return {
          id,
          receiver: mappedEid !== null ? handleIdentity(mappedEid) : null,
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
      deliveryMessages.delete(id);
    }
    return { nextDeadline: result.nextDeadline };
  };

  const note = (
    id: string,
    receiver: Eid | undefined,
    send: SendOptions,
    message?: string
  ) => {
    deliveries.set(id, { host: send.host, receiver });
    if (message !== undefined) {
      deliveryMessages.set(id, message);
    }
    stepRoots?.add(id);
    if (inPump > 0) {
      wake = true;
    }
    if (activeBudget) {
      recordBudgetRoot(activeBudget, id);
    }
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
        deliveryMessages.delete(report.rootDelivery);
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

  const assertNotStopped = (operation: string) => {
    if (latchedStopReason !== undefined) {
      throw new Error(
        `Cannot ${operation}: adapter is stopped (${latchedStopReason})`
      );
    }
  };

  /** Latches the adapter stopped, refusing further Host sends, Pumps, settles and saves */
  const stop = (reason = 'stopped') => {
    if (latchedStopReason === undefined) {
      latchedStopReason = reason;
    }
  };

  const assertCanPump = () => {
    assertNotStopped('pump');
    if (unsettledPending.size > 0) {
      throw new Error(
        `Cannot pump while ${unsettledPending.size} restored pending call(s) remain unsettled: ${[...unsettledPending].join(', ')}`
      );
    }
  };

  /** Settles a restored Pending call before the adapter's first Pump */
  const settle = (callId: string, settlement: Settlement) => {
    assertNotStopped('settle');
    const call = group.settle(callId, settlement);
    unsettledPending.delete(callId);
    return call;
  };

  /**
   * Captures a versioned Adapter checkpoint pairing NorthTalk's Group snapshot
   * with World ID, Entity lifetime state, Allocation floor and Script metadata.
   */
  const save = (saveOptions: SaveCheckpointOptions = {}): EcsTalkCheckpoint => {
    assertNotStopped('save');
    if (inPump > 0) {
      throw new Error('Cannot save while a Pump is in progress');
    }
    if (activeSegments > 0) {
      throw new Error('Cannot save while an active Segment is open');
    }
    if (held.size > 0) {
      throw new Error(
        'Cannot save while uncommitted Entity deletion holds exist'
      );
    }
    const inTx = store.backend.inTransaction();
    const boundEntities: Eid[] = [];
    const retiredEntities: Eid[] = [];
    let floor = allocationFloor;
    for (const eid of entities(store)) {
      if (eid > floor) {
        floor = eid;
      }
    }
    for (const [eid, gen] of generations) {
      if (eid > floor) {
        floor = eid;
      }
      if (typeof gen !== 'number') {
        retiredEntities.push(eid);
      } else if (exists(store, eid) && entityGeneration(store, eid) === gen) {
        boundEntities.push(eid);
      } else if (inTx) {
        throw new Error(
          `Cannot save while Entity ${eid} has an uncommitted deletion`
        );
      } else {
        retiredEntities.push(eid);
      }
    }
    boundEntities.sort((a, b) => a - b);
    retiredEntities.sort((a, b) => a - b);

    const sources = saveOptions.sources ?? 'embedded';
    const groupBytes = group.save({ sources });

    const savedHandles: Record<string, string> = {};
    for (const [eid, obj] of handles) {
      if (isCurrent(eid)) {
        savedHandles[String(eid)] = obj.id;
      }
    }
    const savedPositions: Record<string, string> = {};
    for (const [key, obj] of positions) {
      savedPositions[key] = obj.native.atom;
    }
    const savedScripts: Record<string, CheckpointScriptMeta> = {};
    for (const name of group.scriptNames()) {
      const meta = scriptMeta.get(name);
      if (meta) {
        savedScripts[name] = {
          ...(meta.atomCopy !== undefined ? { atomCopy: meta.atomCopy } : {}),
          owner: { ...meta.owner },
          sourceIdentity: meta.sourceIdentity
        };
      }
    }

    return {
      allocationFloor: floor,
      atoms: [...atomObjects.keys()],
      boundEntities,
      group: groupBytes,
      handles: savedHandles,
      positions: savedPositions,
      retiredEntities,
      scripts: savedScripts,
      services: [...services.keys()],
      sources,
      version: 1,
      worldId: worldId(store)
    };
  };

  /** Pumps the Group once, with the Clock at `now` (epoch microseconds) */
  const pump = (now: bigint): PumpResult => {
    assertCanPump();
    const budget = activeBudget;
    const fuelCap = budget ? budgetFuelCap(budget) : undefined;
    if (budget && fuelCap !== undefined && fuelCap <= 0) {
      const err = makeBudgetError(budget, 'budget_fuel_exhausted', {
        detail: `fuel budget ${budget.fuel} exhausted`
      });
      stop(err.reason);
      throw err;
    }
    // Exclusive manual pumping with Fuel Slices disabled; per-Run limits stay active
    wake = false;
    inPump++;
    let result: PumpResult;
    let observerError: unknown;
    try {
      result = store.transactions.duringExecution(() => {
        const pumped = group.pump(now, {
          ...(fuelCap !== undefined ? { fuelCap } : {}),
          fuelSlice: 0
        });
        if (budget) {
          // Record accounting and fault detection before observer callbacks so a
          // throwing onReport can never bypass unwind or unconditional latching.
          recordBudgetFuel(budget, pumped.fuelUsed);
          collectReportRoots(budget, pumped.reports);
          for (const report of pumped.reports) {
            if ('script' in report && typeof report.script === 'string') {
              recordBudgetScript(budget, report.script);
            }
          }
          // Inspect faults BEFORE forgetEnded clears deliveryMessages for completed roots
          const fault = inspectBudgetFault(budget, pumped.reports);
          observerError = observeReportsSafe(pumped.reports);
          if (budget.pendingFault) {
            const pending = budget.pendingFault;
            budget.pendingFault = undefined;
            unwindBudgetSegments(budget);
            const err = makeBudgetError(budget, pending.reason, {
              detail: pending.detail,
              messageName: pending.messageName
            });
            stop(err.reason);
            throw err;
          }
          if (pumped.state === 'sliced') {
            unwindBudgetSegments(budget);
            const err =
              fault ??
              makeBudgetError(budget, 'budget_fuel_exhausted', {
                detail: `fuel budget ${budget.fuel} exhausted`
              });
            stop(err.reason);
            throw err;
          }
          if (fault) {
            unwindBudgetSegments(budget);
            stop(fault.reason);
            throw fault;
          }
        } else {
          observeReports(pumped.reports);
        }
        return pumped;
      });
    } finally {
      inPump--;
    }

    if (observerError !== undefined) {
      throw observerError;
    }

    return result;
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
    assertCanPump();
    chargeHostSends(
      1,
      [`request:${to.kind.name}:${to.id}:${message}`],
      message
    );
    const requested = group.request(to, { args: [...args], name: message });
    note(requested.id, receiver, send, message);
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
    assertNotStopped('decide');
    chargeHostSends(1, [`decide:${to.kind.name}:${to.id}:${message}`], message);
    const deciding = group.decide(to, { args: [...args], name: message });
    note(deciding.id, receiver, send, message);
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
    assertNotStopped('deliver');
    const obj = handle(eid);
    chargeHostSends(1, [`entity:${eid}:${message}`], message);
    const id = group.deliver(obj, { args: [...args], name: message });
    note(id, eid, send, message);
    return id;
  };

  /** Broadcasts a message to every listening Script in the Group */
  const broadcast = (
    message: string,
    args: readonly Value[] = [],
    send: SendOptions = {}
  ) => {
    assertNotStopped('broadcast');
    chargeHostSends(1, [`broadcast:${message}`], message);
    const id = group.broadcast({ args: [...args], name: message });
    note(id, undefined, send, message);
    return id;
  };

  /** Delivers a message to a Service Script without waiting for a reply */
  const deliverService = (
    service: string,
    message: string,
    args: readonly Value[] = [],
    send: SendOptions = {}
  ) => {
    assertNotStopped('deliverService');
    const obj = serviceObject(service);
    chargeHostSends(1, [`service:${service}:${message}`], message);
    const id = group.deliver(obj, {
      args: [...args],
      name: message
    });
    note(id, undefined, send, message);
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
    assertNotStopped('deliverScript');
    const target = scriptHandle(script);
    chargeHostSends(1, [`script:${script}:${message}`], message);
    const id = target.deliver({ args: [...args], name: message });
    note(id, undefined, send, message);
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
    assertNotStopped('deliverTo');
    requireGroupObject(target);
    const receiver = isEntityObject(target) ? live(target) : undefined;
    chargeHostSends(
      1,
      [`${target.kind.name}:${target.id}:${message}`],
      message
    );
    const id = group.deliver(target, { args: [...args], name: message });
    note(id, receiver, send, message);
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
    const run = (): DeliverBatchResult => {
      assertCanPump();
      // Resolve and validate every target first so a bad item never half-enqueues
      const labels: string[] = [];
      let lastMessage: string | undefined;
      const resolved = items.map(item => {
        const args = [...(item.args ?? [])];
        const send: SendOptions =
          item.host === undefined ? {} : { host: item.host };
        lastMessage = item.message;
        if ('broadcast' in item) {
          if (!item.broadcast) {
            throw new RangeError(
              'Invalid batch delivery: broadcast must be true'
            );
          }
          labels.push(`broadcast:${item.message}`);
          return () => {
            const id = group.broadcast({ args, name: item.message });
            note(id, undefined, send, item.message);
            return id;
          };
        }
        if ('to' in item) {
          const obj = handle(item.to);
          const eid = item.to;
          labels.push(`entity:${eid}:${item.message}`);
          return () => {
            const id = group.deliver(obj, { args, name: item.message });
            note(id, eid, send, item.message);
            return id;
          };
        }
        if ('service' in item) {
          const obj = serviceObject(item.service);
          labels.push(`service:${item.service}:${item.message}`);
          return () => {
            const id = group.deliver(obj, { args, name: item.message });
            note(id, undefined, send, item.message);
            return id;
          };
        }
        if ('script' in item) {
          const target = scriptHandle(item.script);
          labels.push(`script:${item.script}:${item.message}`);
          return () => {
            const id = target.deliver({ args, name: item.message });
            note(id, undefined, send, item.message);
            return id;
          };
        }
        requireGroupObject(item.target);
        const receiver = isEntityObject(item.target)
          ? live(item.target)
          : undefined;
        labels.push(
          `${item.target.kind.name}:${item.target.id}:${item.message}`
        );
        return () => {
          const id = group.deliver(item.target, { args, name: item.message });
          note(id, receiver, send, item.message);
          return id;
        };
      });

      // Charge the entire batch before enqueueing any item
      if (resolved.length > 0) {
        chargeHostSends(resolved.length, labels, lastMessage);
      }

      const ids = resolved.map(enqueue => enqueue());
      const nextDeadline = pumpUntilIdle(now, batchOptions);
      return { ids, nextDeadline };
    };

    return batchOptions.budget ? withBudget(batchOptions.budget, run) : run();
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

  // Expand one source edit to every loaded Message Path position. The
  // adapter owns the mapping, while NorthTalk owns continuity and routing.
  const reviewScripts = (
    target: Store,
    edits: ScriptEdit[]
  ): ScriptBatch | undefined => {
    if (target !== store || latchedStopReason !== undefined) {
      return;
    }
    const replacements: {
      identity: string;
      meta: CheckpointScriptMeta;
      name: string;
      previous: string;
      source: string;
    }[] = [];
    for (const { owner, previous, source } of edits) {
      const primary =
        owner.kind === 'atom' ? owner.name : entityScripts.get(owner.eid);
      if (
        !primary ||
        typeof source !== 'string' ||
        (owner.kind === 'entity' && !isCurrent(owner.eid))
      ) {
        return;
      }
      const names = [primary];
      if (owner.kind === 'atom') {
        if (atomSources.get(owner.name)?.source !== previous) {
          return;
        }
        for (const [name, atom] of copies) {
          if (atom === owner.name) {
            names.push(name);
          }
        }
      }
      for (const name of names) {
        const meta = scriptMeta.get(name);
        if (
          !meta ||
          meta.sourceIdentity !== codeIdentity('script', name, previous)
        ) {
          return;
        }
        replacements.push({
          identity: codeIdentity('script', name, source),
          meta,
          name,
          previous,
          source
        });
      }
    }
    try {
      const baseline = group.preflightReload(
        replacements.map(({ name, previous }) => ({ name, source: previous }))
      );
      if (baseline.status !== 'ready' || baseline.changes.length) {
        return;
      }
      const result = group.preflightReload(
        replacements.map(({ name, source }) => ({ name, source }))
      );
      if (result.status !== 'ready' || result.findings.length) {
        return;
      }
      let claimed: string | undefined;
      return {
        prepare() {
          if (latchedStopReason !== undefined || reloadAttemptId) {
            return;
          }
          const id = crypto.randomUUID();
          claimed = id;
          reloadAttemptId = id;
          let attempt;
          try {
            attempt = group.prepareReload(result.plan, id);
          } catch (error) {
            // Preparation may have reserved the Group before losing its reply.
            try {
              attempt = group.reloadAttempt(id);
            } catch (queryError) {
              if (
                queryError instanceof HostError &&
                queryError.code === 'invalid value'
              ) {
                reloadAttemptId = undefined;
                throw error;
              }
              throw queryError;
            }
          }
          if (attempt.status === 'stale') {
            reloadAttemptId = undefined;
            return;
          }
          if (attempt.status !== 'prepared') {
            throw new Error('Unexpected Reload decision');
          }
          const prepared = attempt;
          const release = () => {
            group.releaseReloadAttempt(id);
            reloadAttemptId = undefined;
          };
          return {
            abort() {
              prepared.abort();
              release();
            },
            publish() {
              prepared.publish();
              for (const { identity, meta, name, source } of replacements) {
                scriptMeta.set(name, { ...meta, sourceIdentity: identity });
                if (meta.owner.kind === 'atom' && !meta.atomCopy) {
                  atomSources.get(meta.owner.name)!.source = source;
                }
              }
              reloadRevision++;
              release();
            }
          };
        },
        review: { changes: result.changes, findings: result.findings },
        get uncertain() {
          return claimed !== undefined && reloadAttemptId === claimed;
        }
      };
    } catch {
      // An unsupported runtime or a closed Group cannot establish continuity.
      return;
    }
  };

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
    get group(): Group {
      return group;
    },
    handle,
    inspectActiveRuns,
    inspectScripts,
    isScripted,
    get isStopped() {
      return latchedStopReason !== undefined;
    },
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
    /** Query the outstanding reservation after a lost World acknowledgement. */
    get reloadAttemptId() {
      return reloadAttemptId;
    },
    get reloadRevision() {
      return reloadRevision;
    },
    request,
    requestService,
    requireCurrent,
    reviewScripts,
    rollbackStep,
    save,
    scriptName,
    segmentCoordinator,
    settle,
    stop,
    timerArgs,
    withBudget,
    worldAccess,
    worldCapability
  };

  for (const make of options.capabilities ?? []) {
    hostCapabilities.push(make(talk as EcsTalk));
  }

  const attachObserver = () => {
    store.transactions.observeEntities(group, {
      committed: finish,
      created: remember,
      reconcile,
      restored(eid, previous) {
        // Only a Handle can outlive a creation undone by this rollback.
        const first = generations.get(eid);
        if (
          typeof first === 'number' &&
          first > previous &&
          !handles.has(eid)
        ) {
          generations.delete(eid);
        }
      }
    });
  };

  if (!restoreConfig) {
    group = newGroup({ name: options.name ?? 'world', trace: options.trace });
    attachObserver();
    for (const eid of query(store)) {
      remember(eid);
      handle(eid);
    }
    return { talk };
  }

  // -- Restore from versioned adapter checkpoint ----------------------------
  const { checkpoint, options: restoreOptions } = restoreConfig;
  if (
    !checkpoint ||
    typeof checkpoint !== 'object' ||
    checkpoint.version !== 1 ||
    !ArrayBuffer.isView(checkpoint.group) ||
    Object.prototype.toString.call(checkpoint.group) !==
      '[object Uint8Array]' ||
    typeof checkpoint.worldId !== 'string' ||
    !Number.isSafeInteger(checkpoint.allocationFloor) ||
    checkpoint.allocationFloor < 0
  ) {
    throw new RangeError('Invalid adapter checkpoint');
  }

  const onMismatch = restoreOptions.onMismatch ?? 'reject';
  const allowLoss = restoreOptions.allowLoss ?? false;
  const keepMailbox = restoreOptions.keepMailbox ?? false;
  const mapEntity = restoreOptions.mapEntity;

  const savedToCurrent = new Map<Eid, Eid>();
  const retiredInTarget = new Set<Eid>();

  if (!mapEntity) {
    const actualWorldId = worldId(store);
    if (checkpoint.worldId !== actualWorldId) {
      throw new Error(
        `Checkpoint worldId '${checkpoint.worldId}' does not match target World '${actualWorldId}' (supply mapEntity to restore into a rebuilt World)`
      );
    }
    for (const retiredEid of checkpoint.retiredEntities) {
      if (exists(store, retiredEid)) {
        throw new Error(
          `Cannot restore checkpoint: Entity ${retiredEid} is retired in checkpoint but live in target World`
        );
      }
      retiredInTarget.add(retiredEid);
    }
    for (const savedEid of checkpoint.boundEntities) {
      if (exists(store, savedEid)) {
        savedToCurrent.set(savedEid, savedEid);
      } else {
        retiredInTarget.add(savedEid);
      }
    }
  } else {
    for (const retiredEid of checkpoint.retiredEntities) {
      const mapped = mapEntity(retiredEid);
      if (mapped !== undefined && exists(store, mapped)) {
        throw new Error(
          `Cannot restore checkpoint: retired Entity ${retiredEid} maps to live Entity ${mapped}`
        );
      }
    }
    const usedTargets = new Set<Eid>();
    for (const savedEid of checkpoint.boundEntities) {
      const mapped = mapEntity(savedEid);
      if (mapped === undefined) {
        continue;
      }
      if (
        !Number.isSafeInteger(mapped) ||
        mapped < 1 ||
        !exists(store, mapped)
      ) {
        throw new Error(
          `Cannot restore checkpoint: mapped Entity ${String(mapped)} (for saved Entity ${savedEid}) does not exist in target World`
        );
      }
      if (usedTargets.has(mapped)) {
        throw new Error(
          `Cannot restore checkpoint: mapEntity is not injective (multiple saved Entities map to ${mapped})`
        );
      }
      usedTargets.add(mapped);
      savedToCurrent.set(savedEid, mapped);
    }
  }

  const savedObjectIdToSavedEid = new Map<string, Eid>();
  for (const [savedEidStr, savedObjectId] of Object.entries(
    checkpoint.handles
  )) {
    savedObjectIdToSavedEid.set(savedObjectId, Number(savedEidStr));
    occupiedEntityObjectIds.add(savedObjectId);
  }

  const savedAtomSet = new Set(checkpoint.atoms);
  const savedServiceSet = new Set(checkpoint.services);
  const savedPositionObjectIds = new Map<string, string>();
  for (const [key, atom] of Object.entries(checkpoint.positions)) {
    savedPositionObjectIds.set(`${atom} (${key})`, atom);
  }

  // Re-register any Host-supplied custom ObjectKinds so NorthTalk's restore
  // binds saved custom Host Objects to the caller's exact kind definitions.
  for (const kind of restoreOptions.objectKinds ?? []) {
    if (kind.name === ENTITY_KIND || kind.name === ATOM_KIND) {
      throw new RangeError(
        `Cannot override built-in Object Kind '${kind.name}' via objectKinds`
      );
    }
    defineObjectKind({
      ...(kind.elements ? { elements: kind.elements } : {}),
      name: kind.name,
      parentKinds: [...kind.parentKinds],
      props: Object.fromEntries(kind.props)
    });
  }

  const defaultGrants: Record<string, Grant<unknown>> = grants(undefined);
  const restored = restoreGroup(checkpoint.group, {
    grants: (_script, name) => defaultGrants[name],
    keepMailbox,
    libraries: restoreOptions.libraries ?? [],
    name: options.name ?? 'world',
    onMismatch,
    resolve: (kind, id) => {
      if (kind === ENTITY_KIND) {
        const savedEid = savedObjectIdToSavedEid.get(id);
        if (savedEid !== undefined) {
          const currentEid = savedToCurrent.get(savedEid);
          if (currentEid !== undefined) {
            return { native: { eid: currentEid } };
          }
        }
        return undefined;
      }
      if (kind === ATOM_KIND) {
        if (savedAtomSet.has(id)) {
          return { native: { atom: id } };
        }
        if (id.startsWith('service:')) {
          const service = id.slice('service:'.length);
          if (savedServiceSet.has(service)) {
            return { native: { atom: service } };
          }
        }
        const posAtom = savedPositionObjectIds.get(id);
        if (posAtom !== undefined) {
          return { native: { atom: posAtom } };
        }
      }
      return restoreOptions.resolve?.(kind, id);
    },
    ...(restoreOptions.scriptSources
      ? { scriptSources: restoreOptions.scriptSources }
      : {})
  });

  if (
    !allowLoss &&
    (restored.result.discardedRuns.length > 0 ||
      restored.result.abandonedCalls.length > 0 ||
      restored.result.droppedMessages.length > 0)
  ) {
    throw new Error(
      `Restore refused because allowLoss is false (discardedRuns: ${restored.result.discardedRuns.length}, abandonedCalls: ${restored.result.abandonedCalls.length}, droppedMessages: ${restored.result.droppedMessages.length})`
    );
  }

  // Validate and apply candidate replacement sources on embedded restores
  const reports = [...restored.result.reports];
  const reloaded = [...restored.result.reloaded];
  const reloadedByCandidate = new Set<string>();
  const updatedIdentities = new Map<string, string>();
  if (restoreOptions.scripts) {
    const inspection = restored.group.inspect();
    const liveRuns = restored.group.liveRuns();
    const toReload: { identity: string; name: string; source: string }[] = [];

    for (const [name, newSource] of Object.entries(restoreOptions.scripts)) {
      const meta = checkpoint.scripts[name];
      const scriptHandle = restored.group.script(name);
      if (!meta || !scriptHandle) {
        throw new Error(`Cannot reload unknown Script ${name}`);
      }
      const newIdentity = codeIdentity('script', name, newSource);
      if (meta.sourceIdentity === newIdentity) {
        continue;
      }
      if (onMismatch === 'reject') {
        throw new Error(
          `Restore refused: Script ${name} source changed and onMismatch is 'reject'`
        );
      }
      const hasActiveRun = liveRuns.some(r => r.script === name);
      const hasPendingCall = restored.result.pending.some(
        p => p.script === name
      );
      const scriptView = inspection.scripts.find(s => s.name === name);
      const hasDroppableMailbox =
        !keepMailbox && (scriptView?.mailbox.length ?? 0) > 0;
      if (
        !allowLoss &&
        (hasActiveRun || hasPendingCall || hasDroppableMailbox)
      ) {
        throw new Error(
          `Restore refused: changed Script ${name} has active work and allowLoss is false`
        );
      }
      toReload.push({ identity: newIdentity, name, source: newSource });
    }

    for (const entry of toReload) {
      const reloadReports = restored.group
        .script(entry.name)!
        .reload(entry.source, 'carry variables', { keepMailbox });
      reports.push(...reloadReports);
      reloadedByCandidate.add(entry.name);
      if (!reloaded.includes(entry.name)) {
        reloaded.push(entry.name);
      }
      updatedIdentities.set(entry.name, entry.identity);
    }
  }

  // All validations succeeded: publish restored Group & rebuild adapter tables
  group = restored.group;

  if (!mapEntity) {
    advanceEntityIdFloor(store, checkpoint.allocationFloor);
    allocationFloor = checkpoint.allocationFloor;
  }
  for (const eid of entities(store)) {
    noteFloor(eid);
  }

  for (const [, currentEid] of savedToCurrent) {
    generations.set(currentEid, entityGeneration(store, currentEid));
  }
  for (const retiredEid of retiredInTarget) {
    generations.set(retiredEid, {
      retired: entityGeneration(store, retiredEid)
    });
  }

  for (const [savedEidStr, savedObjectId] of Object.entries(
    checkpoint.handles
  )) {
    const savedEid = Number(savedEidStr);
    const currentEid = savedToCurrent.get(savedEid);
    if (currentEid === undefined) {
      continue;
    }
    const obj = group.objectById(ENTITY_KIND, savedObjectId) as
      HostObject<EntityNative> | undefined;
    if (obj) {
      handles.set(currentEid, obj);
      objectIdToEid.set(savedObjectId, currentEid);
    }
  }

  for (const atom of checkpoint.atoms) {
    const obj = group.objectById(ATOM_KIND, atom) as
      HostObject<AtomNative> | undefined;
    if (obj) {
      atomObjects.set(atom, obj);
    }
  }
  for (const service of checkpoint.services) {
    const obj = group.objectById(ATOM_KIND, `service:${service}`) as
      HostObject<AtomNative> | undefined;
    if (obj) {
      services.set(service, obj);
    }
  }
  for (const [key, atom] of Object.entries(checkpoint.positions)) {
    const obj = group.objectById(ATOM_KIND, `${atom} (${key})`) as
      HostObject<AtomNative> | undefined;
    if (obj) {
      positions.set(key, obj);
    }
  }

  for (const [atom, entry] of Object.entries(
    restoreOptions.atomSources ?? {}
  )) {
    atomSources.set(
      atom,
      typeof entry === 'string'
        ? { options: {}, source: entry }
        : { options: entry.options ?? {}, source: entry.source }
    );
  }
  for (const [name, source] of Object.entries(restoreOptions.scripts ?? {})) {
    if (savedAtomSet.has(name)) {
      const existing = atomSources.get(name);
      atomSources.set(name, { options: existing?.options ?? {}, source });
    }
  }

  const liveScriptNames = new Set(group.scriptNames());
  for (const [name, meta] of Object.entries(checkpoint.scripts)) {
    if (!liveScriptNames.has(name)) {
      continue;
    }
    const sourceIdentity = updatedIdentities.get(name) ?? meta.sourceIdentity;
    if (meta.atomCopy !== undefined) {
      copies.set(name, meta.atomCopy);
    }
    if (meta.owner.kind === 'entity') {
      const currentEid = savedToCurrent.get(meta.owner.savedEid);
      if (currentEid !== undefined) {
        entityScripts.set(currentEid, name);
        scriptMeta.set(name, {
          owner: { kind: 'entity', savedEid: currentEid },
          sourceIdentity
        });
      }
    } else {
      scriptMeta.set(name, {
        ...(meta.atomCopy !== undefined ? { atomCopy: meta.atomCopy } : {}),
        owner: { ...meta.owner },
        sourceIdentity
      });
    }
  }

  const remainingPending = restored.result.pending.filter(
    p => !reloadedByCandidate.has(p.script)
  );
  for (const pending of remainingPending) {
    unsettledPending.add(pending.id);
  }

  attachObserver();
  for (const eid of query(store)) {
    if (!generations.has(eid)) {
      remember(eid);
      handle(eid);
    }
  }

  observeReports(reports);

  return {
    result: {
      ...restored.result,
      pending: remainingPending,
      reloaded,
      reports
    },
    talk
  };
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
) => buildEcsTalk(world, options).talk;

/** The adapter `createEcsTalk` returns */
export type EcsTalk = ReturnType<typeof createEcsTalk>;

/**
 * Restores a versioned adapter checkpoint into a fresh `EcsTalk` adapter on
 * `world`. Validates the checkpoint and any entity remapping before mutating
 * the target Store or publishing the restored Group.
 */
export const restoreEcsTalk = <TComponents extends Components>(
  world: World<TComponents>,
  checkpoint: EcsTalkCheckpoint,
  options: RestoreEcsTalkOptions = {}
): RestoreEcsTalkResult => {
  const built = buildEcsTalk(world, options, { checkpoint, options });
  return { ...built.result!, talk: built.talk };
};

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
