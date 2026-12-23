/**
 * The contract between the Store and a storage backend.
 *
 * **Experimental.** The contract may change until the memory and SQLite
 * backends have both used it, and isn't yet supported for backends outside
 * this package (ADR 0004).
 *
 * The Store checks every operation before the backend sees it ([ADR
 * 0005](../../../../../docs/adr/0005-the-store-backend-contract-is-synchronous-and-checks-before-the-backend.md)):
 * definitions are validated and the steps between two of them worked out,
 * values are checked and their defaults applied, and queries are
 * normalised. The backend carries out References, queries, Change sets,
 * transactions and redefinitions in its own way, giving the results and
 * errors in `spec/store.md`. Every operation but opening is synchronous.
 *
 * A backend reports the portable failures as a `StoreError` with the code
 * the spec gives, and any other failure under its own name, such as
 * `sqlite`.
 */
import type { Change, Column, Component } from './component';

export type Eid = number;
export type Data = Record<string, unknown>;

export type Op = '==' | '!=' | '<' | '<=' | '>' | '>=' | 'in';

/** A condition the Store has checked: its component is defined, its property exists */
export type StoreCondition = {
  /** The property's definition */
  column: Column;
  name: string;
  op: Op;
  prop: string;
  /**
   * For `in`, a list. It may be of another kind than the property, and then
   * equals nothing and has no order. For a `json` or `array` property it is
   * JSON as it would read back.
   */
  value: unknown;
};

export type StoreOrder = { dir: 'asc' | 'desc'; name: string; prop: string };

/**
 * A query the Store has normalised. Every component in `with` and `where`
 * is defined: the Store answers a query naming an undefined one with
 * nothing, without asking the backend.
 */
export type StoreQuery = {
  eids?: readonly Eid[];
  limit?: number;
  /** Skip this many (TypeScript only) */
  offset?: number;
  orderBy: readonly StoreOrder[];
  where: readonly StoreCondition[];
  /** Components every result has, including those `where` names */
  with: readonly string[];
  /** Components no result has, those that are defined (TypeScript only) */
  without: readonly string[];
};

/**
 * One component noted in the Change set: the first time it was touched
 * since the set was last taken, and whether the entity had it before then
 */
export type ChangeNote = { eid: Eid; existed: boolean; name: string };

/** An atom or entity that owns a Script, with the Script's source path */
export type ScriptOwner =
  | { kind: 'atom'; name: string; src: string }
  | { eid: Eid; kind: 'entity'; src: string };

/**
 * The EDL history operations a storage backend provides: Lineage, Script
 * owners, deleted Definition names, saved EDL values and the EDL hash.
 * Live Definition names live in the ordinary `edl_definition` component.
 *
 * Values cross this contract as structured ECS values; each backend owns its
 * own storage encoding. Deleting an entity preserves its deleted Definition
 * name (including through cascades) and ensures it has no live Lineage,
 * Script owner or saved EDL values; a newly allocated entity starts with
 * none, even when an entity ID is reused.
 */
export type StoreEdlBackend = {
  /** The ordered base atoms an atom extends, or undefined if no such atom */
  atomLineage: (name: string) => string[] | undefined;
  /** Every recorded atom name, in EDL declaration order */
  atomNames: () => string[];
  /** Forgets a deleted Definition name */
  deleteDeletedName: (name: string) => void;
  /** Every deleted Definition name with the entity ID it previously held */
  deletedNames: () => Map<string, Eid>;
  /** Ensures EDL storage and deleted-name tracking are ready */
  ensure: () => void;
  /** The ordered base atoms a live entity was built from (empty if none or deleted) */
  entityLineage: (eid: Eid) => string[];
  /** The hash of the EDL the World was last built or migrated from */
  hash: () => string | undefined;
  /** Records a deleted Definition name with its historical entity ID */
  putDeletedName: (name: string, eid: Eid) => void;
  /** Replaces all atoms' Lineage and Script ownership in declaration order */
  replaceAtoms: (
    atoms: readonly { bases: readonly string[]; name: string; src?: string }[]
  ) => void;
  /**
   * Live Script owners: current Atoms in declaration order, then current
   * entities in declaration order, then surviving unmentioned entities in
   * their previous relative order. Deleted entities are excluded.
   */
  scriptOwners: () => ScriptOwner[];
  /** Records an entity's ordered base atoms */
  setEntityLineage: (eid: Eid, bases: readonly string[]) => void;
  /** Records the EDL hash */
  setHash: (hash: string) => void;
  /** Replaces the normalised component values the EDL last set on an entity */
  setValues: (eid: Eid, values: Readonly<Record<string, Data>>) => void;
  /**
   * Updates Script ownership for the mentioned entities in declaration order
   * (`src: undefined` removes a Script) and appends any surviving unmentioned
   * entity Script owners in their previous relative order.
   */
  syncEntityScripts: (entries: readonly { eid: Eid; src?: string }[]) => void;
  /** The normalised component values the EDL last set on a live entity */
  values: (eid: Eid) => Record<string, Data>;
};

/** A scheduled timer as the Store holds it */
export type StoredTimer = {
  args: string;
  at: number;
  id: number;
  message: string;
  name: string;
  owner: Eid;
  script: string;
};

/** A timer to schedule, with already-encoded arguments */
export type NewStoredTimer = Omit<StoredTimer, 'id'>;

/** Filter options for `StoreEngineBackend.listTimers` */
export type TimerFilter = {
  dueAt?: number;
  id?: number;
  owner?: Eid;
  script?: string;
};

/** A Waiting input as a restart reports it */
export type StoredWaiting = { actor: Eid | null; input: string };

/** A committed Step receipt keyed by its Host-supplied Idempotency key */
export type StoredReceipt = {
  /** Whether a Host receipt result was recorded */
  hasResult: boolean;
  /** World-scoped Idempotency key */
  key: string;
  /** JSON-compatible Host result, present when `hasResult` is true */
  result?: unknown;
  /** World time (ms) at which the Step committed */
  worldTime: number;
};

/** Options for pruning stored Step receipts */
export type PruneReceiptsOptions = {
  /** Prune receipts with `worldTime < beforeWorldTime` */
  beforeWorldTime?: number;
  /** Prune only receipts whose keys are in this list */
  keys?: readonly string[];
};

/** Supported key types for transactional Host collections (ADR 0004) */
export type HostKeyType = 'int' | 'string';

/** A Host collection key: UTF-8 string or safe integer in ±(2^53 - 1) */
export type HostKey = number | string;

/** Options for scanning a Host collection */
export type HostScanOptions = {
  /** Inclusive lower bound (in key order) */
  from?: HostKey;
  /** Maximum entries to return */
  limit?: number;
  /** Key order (`asc` by default) */
  order?: 'asc' | 'desc';
  /** Inclusive upper bound (in key order) */
  to?: HostKey;
};

/** Result of a Host collection lookup, distinguishing stored `null` from missing */
export type HostGetResult = { found: false } | { found: true; value: unknown };

/**
 * Transactional Host collection operations a storage backend provides.
 * Every operation participates in the Store's transactions and savepoints.
 */
export type StoreHostBackend = {
  /** Declared Host collections and their key types */
  collections: () => Map<string, HostKeyType>;
  /** Number of entries in `collection` */
  count: (collection: string, keyType: HostKeyType) => number;
  /** Declares `collection` with `keyType` (idempotent when already declared with same type) */
  define: (collection: string, keyType: HostKeyType) => void;
  /** Removes `key` from `collection`, if present */
  delete: (collection: string, keyType: HostKeyType, key: HostKey) => void;
  /** Reads `key` from `collection`, distinguishing stored `null` from missing */
  get: (
    collection: string,
    keyType: HostKeyType,
    key: HostKey
  ) => HostGetResult;
  /** Stores JSON-compatible `value` under `key` in `collection` */
  put: (
    collection: string,
    keyType: HostKeyType,
    key: HostKey,
    value: unknown
  ) => void;
  /** Scans entries in `collection`, ordered numerically (`int`) or by UTF-8 bytes (`string`) */
  scan: (
    collection: string,
    keyType: HostKeyType,
    options?: HostScanOptions
  ) => [HostKey, unknown][];
};

/**
 * The engine state operations a storage backend provides: integer World
 * time, durable timers (cascading on owner deletion) and Waiting inputs.
 * Every operation participates in the Store's transactions and savepoints.
 */
export type StoreEngineBackend = {
  /** Removes the timer of this owner, script and name, if any */
  cancelTimer: (owner: Eid, script: string, name: string) => void;
  /** Removes a Waiting input row by id */
  deleteWaiting: (id: number) => void;
  /** Ensures engine storage is ready */
  ensure: () => void;
  /** Reads a Step receipt by Idempotency key, or undefined when absent */
  getReceipt: (key: string) => StoredReceipt | undefined;
  /** Inserts a Waiting input and returns its row id */
  insertWaiting: (actor: Eid | null, input: string) => number;
  /** Lists all stored Step receipts ordered by key ascending */
  listReceipts: () => StoredReceipt[];
  /**
   * Lists timers matching `filter`. Ordered by `(at, id)` when `dueAt` is
   * set, and by `id` otherwise.
   */
  listTimers: (filter?: TimerFilter) => StoredTimer[];
  /** Lists all Waiting inputs in insertion order without removing them */
  listWaiting: () => StoredWaiting[];
  /** Earliest scheduled timer deadline in microseconds, or undefined */
  nextTimerAt: () => number | undefined;
  /** Prunes matching Step receipts and returns the count removed */
  pruneReceipts: (options?: PruneReceiptsOptions) => number;
  /** Persists a Step receipt atomically in the active transaction */
  putReceipt: (receipt: StoredReceipt) => void;
  /** Removes a timer by id */
  removeTimer: (id: number) => void;
  /**
   * Restores a timer preserving its exact `id` and advances the timer ID
   * counter past it (used by Restore and Fork).
   */
  restoreTimer: (timer: StoredTimer) => void;
  /**
   * Schedules a timer, atomically replacing any existing timer of the same
   * `(owner, script, name)`. Returns the new timer's id, strictly higher
   * than any previously allocated id on this open backend.
   */
  scheduleTimer: (timer: NewStoredTimer) => number;
  /** Records integer World time in milliseconds */
  setWorldTime: (ms: number) => void;
  /** Takes all Waiting inputs in insertion order and clears them */
  takeWaiting: () => StoredWaiting[];
  /** Last committed integer World time in milliseconds (0 if unset) */
  worldTime: () => number;
};

/** Committed state by category. Clocks are present at non-zero values.
 * Excludes identity, temporary Change sets and session allocation counters. */
export type StatePresence = {
  components: boolean;
  customTables: boolean;
  edl: boolean;
  entities: boolean;
  frameTime: boolean;
  host: boolean;
  receipts: boolean;
  systems: boolean;
  timers: boolean;
  unknownMetadata: boolean;
  waiting: boolean;
  worldTime: boolean;
};

export type StoreBackend = {
  /** Raises the open Store's Entity ID allocation floor to at least `minId`, outside rollback. */
  advanceEntityIdFloor: (minId: Eid) => void;
  begin: () => void;
  close: () => void;
  commit: () => void;
  /** Allocates the next Entity ID for this open Store, even across rollback. */
  createEntity: () => Eid;
  /**
   * Optional hook for backends that may host external tables outside the
   * standard schema (such as SQLite).
   */
  readonly customTables?: {
    list: () => string[];
    read: (table: string) => Record<string, unknown>[];
  };
  /**
   * Makes the World hold `next`, atomically. `previous` is the definition it
   * holds now, if any, and `changes` the steps between them, empty when the
   * two are equal. It is called even then, so a backend can bring its own
   * structures up to date.
   */
  define: (
    previous: Component | undefined,
    next: Component,
    changes: readonly Change[]
  ) => void;
  /** The definition the World holds under `name`, if any */
  definition: (name: string) => Component | undefined;
  /** The definitions the World holds */
  definitions: () => Component[];
  /** Deletes the entity, applying Reference actions; throws `referenced` */
  deleteEntity: (eid: Eid) => void;
  /** EDL history operations */
  readonly edl: StoreEdlBackend;
  /** Engine state operations */
  readonly engine: StoreEngineBackend;
  /** Every entity, in ascending id order */
  entities: () => Eid[];
  exists: (eid: Eid) => boolean;
  /** TypeScript-only fractional Frame loop clock (0 if unset) */
  frameTime: () => number;
  /** Transactional Host collection operations */
  readonly host: StoreHostBackend;
  /** Inserts a supplied ID known to be absent and advances allocation. */
  insertEntity: (eid: Eid) => void;
  /** True when a transaction or savepoint is currently open on this backend */
  inTransaction: () => boolean;
  /** The name a backend-specific error uses as its code, such as `sqlite` */
  readonly name: string;
  /** Ordered Change set notes, leaving the next take intact */
  peekChanges: () => ChangeNote[];
  /** Inspect state without creating tables or materialising a snapshot. */
  presentState: () => StatePresence;
  recordSystemRun: (name: string, at: number) => void;
  release: (name: string) => void;
  /** Takes a component from an entity, if it has it */
  remove: (component: Component, eid: Eid) => void;
  rollback: () => void;
  /** Rolls back to the savepoint and ends it */
  rollbackTo: (name: string) => void;
  /** Opens a savepoint, which starts a transaction if none is open */
  savepoint: (name: string) => void;
  /**
   * The entities matching `query`, in order, each with its data for those of
   * `selected` it has. With nothing selected, the data is empty.
   */
  select: (
    query: StoreQuery,
    selected: readonly Component[]
  ) => [Eid, Record<string, Data>][];
  /** Records the TypeScript-only fractional Frame loop clock */
  setFrameTime: (time: number) => void;
  /** Updates the World's canonical UUID (used by Restore and Fork on an empty destination) */
  setWorldId: (worldId: string) => void;
  /** Each System's recorded time (arming or run), in its caller's units */
  systemRuns: () => Map<string, number>;
  /** The same notes as peekChanges, starting a new Change set */
  takeChanges: () => ChangeNote[];
  /** The World's stable UUID */
  worldId: () => string;
  /**
   * Gives each entity in `rows` the component, replacing it whole. Each row
   * holds every property's value in column order, checked and defaulted by
   * the Store. All or nothing; throws `unknown_entity` or `constraint`.
   */
  write: (
    component: Component,
    rows: readonly (readonly [Eid, readonly unknown[]])[]
  ) => void;
};
