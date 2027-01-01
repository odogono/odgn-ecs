import type {
  Data,
  Eid,
  StoreCondition,
  StoreOrder,
  StoreQuery
} from './backend';
import type { Column, Component } from './component';
import { identity, type EntityIdentity } from './identity';
import {
  normaliseQuery,
  select,
  type Condition,
  type Order,
  type QueryOptions,
  type Store
} from './index';
import { checkJsonValue } from './json';
import {
  collectDeletionClosure,
  safeErrorKind,
  type DeletionClosure
} from './observer-helpers';
import { OrderTree } from './order-tree';
import { colEqual, compareOrderValues, matchesCondition } from './query-eval';

export type QueryResyncReason =
  'overflow' | 'schema_changed' | 'unconfirmed_commit' | 'world_replaced';

export type QuerySubscriptionStatus =
  'active' | 'disposed' | 'failed' | 'resync_required';

export type QuerySubscriptionOptions = {
  /** Only these entities */
  eids?: readonly Eid[];
  /** At most this many results in the window (unbounded when omitted) */
  limit?: number;
  /** Maximum UTF-8 bytes of buffered unpulled projected payloads (default 1,048,576) */
  maxBytes?: number;
  /** Maximum distinct Entities in the unpulled delta (default 1,000) */
  maxChanges?: number;
  /** Non-negative window offset (default 0) */
  offset?: number;
  /** Entity id breaks ties */
  orderBy?: readonly Order[];
  /** Component names to project with each result */
  select?: readonly string[];
  /** Conditions that all hold; each implies its component */
  where?: readonly Condition[];
  /** Components every result has */
  with?: readonly string[];
};

export type QuerySubscriptionItem = EntityIdentity & {
  components: Record<string, Data>;
};

export type QueryDeltaEntered = EntityIdentity & {
  components: Record<string, Data>;
  index: number;
};

export type QueryDeltaMoved = EntityIdentity & {
  index: number;
};

export type QueryDeltaUpdated = EntityIdentity & {
  components: Record<string, Data | null>;
};

export type QueryDelta = {
  entered: QueryDeltaEntered[];
  left: EntityIdentity[];
  moved: QueryDeltaMoved[];
  updated: QueryDeltaUpdated[];
};

export type QuerySubscribeResult =
  | { status: 'busy' }
  | {
      items: QuerySubscriptionItem[];
      status: 'ok';
      subscription: QuerySubscription;
    };

export type QueryPullResult =
  | { delta: QueryDelta; status: 'ok' }
  | { error: 'subscription_failed'; errorKind: string; status: 'failed' }
  | { reason: QueryResyncReason; status: 'resync_required' }
  | { status: 'busy' }
  | { status: 'disposed' };

export type QueryResyncResult =
  | { error: 'subscription_failed'; errorKind: string; status: 'failed' }
  | { items: QuerySubscriptionItem[]; status: 'ok' }
  | { status: 'busy' }
  | { status: 'disposed' };

export type QuerySubscription = {
  dispose(): void;
  pull(): QueryPullResult;
  resync(): QueryResyncResult;
  readonly status: QuerySubscriptionStatus;
};

/** @internal Hook contract registered on StoreTransactions */
export type QuerySubscriberHook = {
  close(): void;
  created(eid: Eid): void;
  defined(name: string): void;
  deletion(
    id: Eid,
    getClosure: () => DeletionClosure
  ): (() => void) | undefined;
  fail(error: unknown): void;
  finish(count: number): void;
  open(replacement: boolean): void;
  removal(id: Eid, name: string): (() => void) | undefined;
  rollback(count?: number): void;
  unconfirmed(active: boolean): void;
  write(
    component: Component,
    rows: readonly (readonly [Eid, readonly unknown[]])[]
  ): (() => void) | undefined;
};

type OrderSpec = StoreOrder & { col: Column };

type SortableEntry = {
  id: Eid;
  sortKey: unknown[];
};

type LiveEntry = SortableEntry & {
  lifetime: string;
};

type BaselineEntry = SortableEntry & {
  components: Record<string, Data>;
  lifetime: string;
};

type PendingEntry =
  | {
      bytes: number;
      components: Record<string, Data>;
      kind: 'entered';
      lifetime: string;
      sortKey: unknown[];
    }
  | {
      bytes: number;
      kind: 'left';
      oldLifetime: string;
    }
  | {
      bytes: number;
      components: Record<string, Data>;
      kind: 'replaced';
      lifetime: string;
      oldLifetime: string;
      sortKey: unknown[];
    }
  | {
      bytes: number;
      components: Record<string, Data>;
      diff: Record<string, Data | null>;
      kind: 'updated';
      lifetime: string;
      sortKey: unknown[];
    };

type TxFrame = {
  createdOrDeleted: Set<Eid>;
  definedComponents: Set<string>;
  replacement: boolean;
  touchedComponents: Set<string>;
  touchedEids: Set<Eid>;
};

const MAX_SAFE = Number.MAX_SAFE_INTEGER;
const encoder = new TextEncoder();

const newFrame = (replacement = false): TxFrame => ({
  createdOrDeleted: new Set(),
  definedComponents: new Set(),
  replacement,
  touchedComponents: new Set(),
  touchedEids: new Set()
});

const validNonNegInt = (n: unknown): n is number =>
  typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;

/** Safely define an own enumerable property for any legal Component name (e.g. `constructor`, `__proto__`). */
const setOwn = <T>(target: Record<string, T>, key: string, value: T): void => {
  Object.defineProperty(target, key, {
    configurable: true,
    enumerable: true,
    value,
    writable: true
  });
};

const getOwn = <T>(record: Record<string, T>, key: string): T | undefined =>
  Object.hasOwn(record, key) ? record[key] : undefined;

const jsonBytes = (data: Data): number => {
  checkJsonValue(data);
  return encoder.encode(JSON.stringify(data)).length;
};

const mapPayloadBytes = (components: Record<string, Data | null>): number => {
  let total = 0;
  for (const data of Object.values(components)) {
    if (data !== null) {
      total += jsonBytes(data);
    }
  }
  return total;
};

const componentEqual = (c: Component, a: Data, b: Data): boolean =>
  c.columns.every(col =>
    colEqual(col, getOwn(a, col.name), getOwn(b, col.name))
  );

const diffComponents = (
  selectDefs: readonly Component[],
  base: Record<string, Data>,
  curr: Record<string, Data>
): Record<string, Data | null> => {
  const diff: Record<string, Data | null> = {};
  for (const c of selectDefs) {
    const prev = getOwn(base, c.name);
    const next = getOwn(curr, c.name);
    if (prev === undefined && next === undefined) {
      continue;
    }
    if (prev !== undefined && next === undefined) {
      setOwn(diff, c.name, null);
    } else if (prev === undefined && next !== undefined) {
      setOwn(diff, c.name, next);
    } else if (!componentEqual(c, prev!, next!)) {
      setOwn(diff, c.name, next!);
    }
  }
  return diff;
};

type CompiledPlan = {
  eidsFilter: Set<Eid> | null;
  fetchNames: string[];
  impossible: boolean;
  orderSpecs: OrderSpec[];
  query: StoreQuery | undefined;
  relevantComponents: Set<string>;
  selectDefs: Component[];
  selectNames: string[];
  where: readonly StoreCondition[];
  withNames: readonly string[];
};

const compileQuery = (
  store: Store,
  rawQuery: QueryOptions,
  rawSelect: readonly string[]
): CompiledPlan => {
  // Normalise without limit/offset so we validate every clause identically to Store.query
  const fullQuery = normaliseQuery(store, {
    ...(rawQuery.eids ? { eids: rawQuery.eids } : {}),
    ...(rawQuery.orderBy ? { orderBy: rawQuery.orderBy } : {}),
    ...(rawQuery.where ? { where: rawQuery.where } : {}),
    ...(rawQuery.with ? { with: rawQuery.with } : {})
  });
  const selectNames = [...new Set(rawSelect)];
  const selectDefs = selectNames
    .map(name => store.components.get(name))
    .filter((c): c is Component => c !== undefined);

  if (!fullQuery) {
    return {
      eidsFilter: rawQuery.eids ? new Set(rawQuery.eids) : null,
      fetchNames: [],
      impossible: true,
      orderSpecs: [],
      query: undefined,
      relevantComponents: new Set(),
      selectDefs,
      selectNames: selectDefs.map(c => c.name),
      where: [],
      withNames: []
    };
  }

  const orderSpecs: OrderSpec[] = fullQuery.orderBy.map(o => {
    const comp = store.components.get(o.name)!;
    const col = comp.columns.find(c => c.name === o.prop)!;
    if (col.type === 'json' || col.type === 'array') {
      throw new TypeError(
        `Query subscription orderBy cannot sort on ${col.type} property '${o.name}.${o.prop}'.`
      );
    }
    return { ...o, col };
  });

  const relevant = new Set<string>([
    ...fullQuery.with,
    ...orderSpecs.map(o => o.name),
    ...selectDefs.map(c => c.name)
  ]);

  return {
    eidsFilter: fullQuery.eids ? new Set(fullQuery.eids) : null,
    fetchNames: [...relevant],
    impossible: false,
    orderSpecs,
    query: fullQuery,
    relevantComponents: relevant,
    selectDefs,
    selectNames: selectDefs.map(c => c.name),
    where: fullQuery.where,
    withNames: fullQuery.with
  };
};

type BuiltBaseline = {
  baseline: Map<Eid, BaselineEntry>;
  items: QuerySubscriptionItem[];
  liveEntries: Map<Eid, LiveEntry>;
  liveTree: OrderTree<LiveEntry>;
  plan: CompiledPlan;
};

class QuerySubscriptionState {
  private store?: Store;
  private unsubscribe?: () => void;
  private readonly rawQuery: QueryOptions;
  private readonly rawSelect: readonly string[];
  private readonly referencedComponents: Set<string>;
  private readonly offset: number;
  private readonly limit: number | null;
  private readonly maxChanges: number;
  private readonly maxBytes: number;

  private _status: QuerySubscriptionStatus = 'active';
  private resyncReason?: QueryResyncReason;
  private errorKind?: string;

  private plan!: CompiledPlan;
  private liveTree!: OrderTree<LiveEntry>;
  private liveEntries = new Map<Eid, LiveEntry>();
  private baseline = new Map<Eid, BaselineEntry>();
  private readonly pending = new Map<Eid, PendingEntry>();
  private readonly sortKeyChanged = new Set<Eid>();
  private pendingBytes = 0;
  private readonly frames: TxFrame[] = [];

  constructor(
    store: Store,
    rawQuery: QueryOptions,
    rawSelect: readonly string[],
    offset: number,
    limit: number | null,
    maxChanges: number,
    maxBytes: number
  ) {
    this.store = store;
    this.rawQuery = rawQuery;
    this.rawSelect = rawSelect;
    this.offset = offset;
    this.limit = limit;
    this.maxChanges = maxChanges;
    this.maxBytes = maxBytes;
    this.referencedComponents = new Set<string>([
      ...(rawQuery.with ?? []),
      ...(rawQuery.where ?? []).map(w => w[0]),
      ...(rawQuery.orderBy ?? []).map(o => o[0]),
      ...rawSelect
    ]);
  }

  get status(): QuerySubscriptionStatus {
    return this._status;
  }

  /** Validate, capture initial baseline and attach to Store commit hooks. */
  init(): QuerySubscriptionItem[] {
    const built = this.buildBaseline(this.store!);
    this.installBaseline(built);
    this.attach(this.store!);
    return built.items;
  }

  private attach(store: Store) {
    this.unsubscribe = store.transactions.observeSubscriptions({
      close: () => this.disposeInternal(),
      created: eid => this.onCreated(eid),
      defined: name => this.onDefined(name),
      deletion: (id, getClosure) => this.prepareDeletion(id, getClosure),
      fail: error => this.fail(error),
      finish: count => this.onFinish(count),
      open: replacement => this.onOpen(replacement),
      removal: (id, name) => this.prepareRemoval(id, name),
      rollback: (count = this.frames.length) => this.onRollback(count),
      unconfirmed: active => this.onUnconfirmed(active),
      write: (component, rows) => this.prepareWrite(component, rows)
    });
  }

  private compareBySortKey(
    specs: readonly OrderSpec[],
    a: SortableEntry,
    b: SortableEntry
  ): number {
    for (let i = 0; i < specs.length; i++) {
      const spec = specs[i]!;
      const c = compareOrderValues(
        spec.col,
        spec.dir,
        a.sortKey[i],
        b.sortKey[i]
      );
      if (c !== 0) {
        return c;
      }
    }
    return a.id - b.id;
  }

  private sortKeysEqual(a: unknown[], b: unknown[]): boolean {
    const specs = this.plan.orderSpecs;
    for (let i = 0; i < specs.length; i++) {
      const spec = specs[i]!;
      if (compareOrderValues(spec.col, spec.dir, a[i], b[i]) !== 0) {
        return false;
      }
    }
    return true;
  }

  /**
   * Compile and read the fresh baseline without mutating existing subscription
   * state, so any read failure leaves the handle intact.
   */
  private buildBaseline(store: Store): BuiltBaseline {
    const plan = compileQuery(store, this.rawQuery, this.rawSelect);
    const compare = (a: LiveEntry, b: LiveEntry) =>
      this.compareBySortKey(plan.orderSpecs, a, b);
    const liveEntries = new Map<Eid, LiveEntry>();
    const baseline = new Map<Eid, BaselineEntry>();

    if (plan.impossible || !plan.query) {
      return {
        baseline,
        items: [],
        liveEntries,
        liveTree: new OrderTree(compare),
        plan
      };
    }

    const fetchNames = [
      ...new Set([...plan.orderSpecs.map(o => o.name), ...plan.selectNames])
    ];
    const rows = select(store, fetchNames, {
      ...(this.rawQuery.eids ? { eids: this.rawQuery.eids } : {}),
      ...(this.rawQuery.orderBy ? { orderBy: this.rawQuery.orderBy } : {}),
      ...(this.rawQuery.where ? { where: this.rawQuery.where } : {}),
      ...(this.rawQuery.with ? { with: this.rawQuery.with } : {})
    });

    const liveList: LiveEntry[] = [];
    const items: QuerySubscriptionItem[] = [];
    const start = this.offset;
    const end = this.limit === null ? rows.length : start + this.limit;

    for (let i = 0; i < rows.length; i++) {
      const [id, dataMap] = rows[i]!;
      const lifetime = identity(store, id).lifetime;
      const sortKey = plan.orderSpecs.map(o => {
        const comp = getOwn(dataMap, o.name);
        return comp === undefined ? null : (getOwn(comp, o.prop) ?? null);
      });
      const entry: LiveEntry = { id, lifetime, sortKey };
      liveList.push(entry);
      liveEntries.set(id, entry);

      if (i >= start && i < end) {
        const projected: Record<string, Data> = {};
        for (const name of plan.selectNames) {
          const val = getOwn(dataMap, name);
          if (val !== undefined) {
            setOwn(projected, name, val);
          }
        }
        baseline.set(id, {
          components: structuredClone(projected),
          id,
          lifetime,
          sortKey
        });
        items.push({
          components: structuredClone(projected),
          id,
          lifetime
        });
      }
    }

    return {
      baseline,
      items,
      liveEntries,
      liveTree: new OrderTree(compare, liveList),
      plan
    };
  }

  private installBaseline(built: BuiltBaseline) {
    this.plan = built.plan;
    this.liveTree = built.liveTree;
    this.liveEntries = built.liveEntries;
    this.baseline = built.baseline;
    this.pending.clear();
    this.sortKeyChanged.clear();
    this.pendingBytes = 0;
    this.frames.length = 0;
  }

  private clearBuffers() {
    this.liveTree?.clear();
    this.liveEntries.clear();
    this.baseline.clear();
    this.pending.clear();
    this.sortKeyChanged.clear();
    this.pendingBytes = 0;
    this.frames.length = 0;
  }

  private requireResync(reason: QueryResyncReason) {
    if (this._status !== 'active') {
      return;
    }
    this._status = 'resync_required';
    this.resyncReason = reason;
    this.clearBuffers();
  }

  private disposeInternal() {
    if (this._status === 'disposed') {
      return;
    }
    this._status = 'disposed';
    this.resyncReason = undefined;
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    this.store = undefined;
    this.clearBuffers();
  }

  private fail(error: unknown) {
    if (this._status === 'disposed' || this._status === 'failed') {
      return;
    }
    this._status = 'failed';
    this.resyncReason = undefined;
    this.errorKind = safeErrorKind(error);
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    this.store = undefined;
    this.clearBuffers();
  }

  private get replacing(): boolean {
    return this.frames[0]?.replacement === true;
  }

  private onOpen(replacement: boolean) {
    if (this._status !== 'active') {
      return;
    }
    this.frames.push(newFrame(replacement));
  }

  private onRollback(count: number) {
    if (this._status !== 'active' || !count || !this.frames.length) {
      return;
    }
    this.frames.splice(-count);
  }

  private onUnconfirmed(active: boolean) {
    if (this._status !== 'active') {
      return;
    }
    if (!active) {
      this.requireResync('unconfirmed_commit');
    }
  }

  private onFinish(count: number) {
    if (this._status !== 'active' || !count || !this.frames.length) {
      return;
    }
    const closed = this.frames.splice(-count);
    if (closed[0]!.replacement) {
      this.requireResync('world_replaced');
      return;
    }
    const parent = this.frames.at(-1);
    const merged = parent ?? closed.shift()!;
    for (const child of closed) {
      for (const id of child.createdOrDeleted) {
        merged.createdOrDeleted.add(id);
      }
      for (const id of child.touchedEids) {
        merged.touchedEids.add(id);
      }
      for (const c of child.touchedComponents) {
        merged.touchedComponents.add(c);
      }
      for (const c of child.definedComponents) {
        merged.definedComponents.add(c);
      }
    }
    if (!parent) {
      this.applyCommitted(merged);
    }
  }

  private onCreated(eid: Eid) {
    if (this._status !== 'active' || this.replacing) {
      return;
    }
    const frame = this.frames.at(-1);
    if (frame) {
      frame.createdOrDeleted.add(eid);
    } else {
      const solo = newFrame();
      solo.createdOrDeleted.add(eid);
      this.applyCommitted(solo);
    }
  }

  private onDefined(name: string) {
    if (this._status !== 'active' || this.replacing) {
      return;
    }
    if (!this.referencedComponents.has(name)) {
      return;
    }
    const frame = this.frames.at(-1);
    if (frame) {
      frame.definedComponents.add(name);
    } else {
      this.requireResync('schema_changed');
    }
  }

  private prepareWrite(
    component: Component,
    rows: readonly (readonly [Eid, readonly unknown[]])[]
  ): (() => void) | undefined {
    if (this._status !== 'active' || this.replacing) {
      return undefined;
    }
    if (
      this.plan.impossible ||
      !this.plan.relevantComponents.has(component.name)
    ) {
      return undefined;
    }
    const eids = rows.map(([id]) => id);
    return () => {
      if (this._status !== 'active' || this.replacing) {
        return;
      }
      const frame = this.frames.at(-1);
      if (frame) {
        frame.touchedComponents.add(component.name);
        for (const id of eids) {
          frame.touchedEids.add(id);
        }
      } else {
        const solo = newFrame();
        solo.touchedComponents.add(component.name);
        for (const id of eids) {
          solo.touchedEids.add(id);
        }
        this.applyCommitted(solo);
      }
    };
  }

  private prepareRemoval(id: Eid, name: string): (() => void) | undefined {
    if (this._status !== 'active' || this.replacing) {
      return undefined;
    }
    if (this.plan.impossible || !this.plan.relevantComponents.has(name)) {
      return undefined;
    }
    return () => {
      if (this._status !== 'active' || this.replacing) {
        return;
      }
      const frame = this.frames.at(-1);
      if (frame) {
        frame.touchedComponents.add(name);
        frame.touchedEids.add(id);
      } else {
        const solo = newFrame();
        solo.touchedComponents.add(name);
        solo.touchedEids.add(id);
        this.applyCommitted(solo);
      }
    };
  }

  private prepareDeletion(
    _id: Eid,
    getClosure: () => DeletionClosure
  ): (() => void) | undefined {
    if (this._status !== 'active' || this.replacing || this.plan.impossible) {
      return undefined;
    }
    const { deleted, nullified } = getClosure();
    return () => {
      if (this._status !== 'active' || this.replacing) {
        return;
      }
      const frame = this.frames.at(-1);
      const target = frame ?? newFrame();
      for (const d of deleted) {
        target.createdOrDeleted.add(d);
      }
      for (const [holder, compName] of nullified) {
        if (this.plan.relevantComponents.has(compName)) {
          target.touchedComponents.add(compName);
          target.touchedEids.add(holder);
        }
      }
      if (!frame) {
        this.applyCommitted(target);
      }
    };
  }

  private evaluateFetched(
    store: Store,
    id: Eid,
    dataMap: Record<string, Data> | undefined
  ): LiveEntry | null {
    if (dataMap === undefined) {
      return null;
    }
    const plan = this.plan;
    for (const req of plan.withNames) {
      if (!Object.hasOwn(dataMap, req)) {
        return null;
      }
    }
    for (const cond of plan.where) {
      const compData = getOwn(dataMap, cond.name);
      if (compData === undefined) {
        return null;
      }
      if (!matchesCondition(cond, getOwn(compData, cond.prop))) {
        return null;
      }
    }
    const sortKey = plan.orderSpecs.map(o => {
      const comp = getOwn(dataMap, o.name);
      return comp === undefined ? null : (getOwn(comp, o.prop) ?? null);
    });
    return { id, lifetime: identity(store, id).lifetime, sortKey };
  }

  private extractProjected(
    dataMap: Record<string, Data>
  ): Record<string, Data> {
    if (this.plan.selectNames.length === 0) {
      return {};
    }
    const out: Record<string, Data> = {};
    for (const name of this.plan.selectNames) {
      const val = getOwn(dataMap, name);
      if (val !== undefined) {
        setOwn(out, name, structuredClone(val));
      }
    }
    return out;
  }

  private readProjected(
    store: Store,
    id: Eid,
    fetched: Map<Eid, Record<string, Data>>
  ): Record<string, Data> {
    if (this.plan.selectNames.length === 0) {
      return {};
    }
    const cached = fetched.get(id);
    if (cached !== undefined) {
      return this.extractProjected(cached);
    }
    const raw = select(store, this.plan.selectNames, { eids: [id] })[0]?.[1];
    return raw ? this.extractProjected(raw) : {};
  }

  private rankInWindow(rank: number): boolean {
    if (rank < this.offset) {
      return false;
    }
    if (this.limit !== null && rank >= this.offset + this.limit) {
      return false;
    }
    return true;
  }

  private applyCommitted(frame: TxFrame) {
    const store = this.store!;
    for (const name of frame.definedComponents) {
      if (this.referencedComponents.has(name)) {
        this.requireResync('schema_changed');
        return;
      }
    }
    if (this.plan.impossible) {
      return;
    }

    const candidates = new Set<Eid>();
    for (const id of frame.createdOrDeleted) {
      if (!this.plan.eidsFilter || this.plan.eidsFilter.has(id)) {
        candidates.add(id);
      }
    }
    let hasRelevantComp = false;
    for (const name of frame.touchedComponents) {
      if (this.plan.relevantComponents.has(name)) {
        hasRelevantComp = true;
        break;
      }
    }
    if (hasRelevantComp) {
      for (const id of frame.touchedEids) {
        if (!this.plan.eidsFilter || this.plan.eidsFilter.has(id)) {
          candidates.add(id);
        }
      }
    }
    if (candidates.size === 0) {
      return;
    }

    const fetched = new Map<Eid, Record<string, Data>>(
      select(store, this.plan.fetchNames, { eids: [...candidates] })
    );

    const windowAffected = new Set<Eid>();
    const offset = this.offset;
    const limit = this.limit;
    const end = limit === null ? null : offset + limit;

    for (const id of candidates) {
      const prev = this.liveEntries.get(id);
      const next = this.evaluateFetched(store, id, fetched.get(id));

      if (
        prev &&
        next &&
        prev.lifetime === next.lifetime &&
        this.sortKeysEqual(prev.sortKey, next.sortKey)
      ) {
        const rank = this.liveTree.rankOf(prev);
        if (this.rankInWindow(rank) || this.baseline.has(id)) {
          windowAffected.add(id);
        }
        continue;
      }

      if (prev) {
        const oldRank = this.liveTree.rankOf(prev);
        this.liveTree.remove(prev);
        this.liveEntries.delete(id);
        if (oldRank < offset) {
          const shiftedOut = this.liveTree.at(offset - 1);
          if (shiftedOut) {
            windowAffected.add(shiftedOut.id);
          }
          if (end !== null && limit! > 0) {
            const shiftedIn = this.liveTree.at(end - 1);
            if (shiftedIn) {
              windowAffected.add(shiftedIn.id);
            }
          }
        } else if (end === null || oldRank < end) {
          windowAffected.add(id);
          if (end !== null && limit! > 0) {
            const shiftedIn = this.liveTree.at(end - 1);
            if (shiftedIn) {
              windowAffected.add(shiftedIn.id);
            }
          }
        }
      }

      if (next) {
        this.liveTree.insert(next);
        this.liveEntries.set(id, next);
        const newRank = this.liveTree.rankOf(next);
        if (newRank < offset) {
          const shiftedIn = this.liveTree.at(offset);
          if (shiftedIn) {
            windowAffected.add(shiftedIn.id);
          }
          if (end !== null && limit! > 0) {
            const shiftedOut = this.liveTree.at(end);
            if (shiftedOut) {
              windowAffected.add(shiftedOut.id);
            }
          }
        } else if (end === null || newRank < end) {
          windowAffected.add(id);
          if (end !== null && limit! > 0) {
            const shiftedOut = this.liveTree.at(end);
            if (shiftedOut) {
              windowAffected.add(shiftedOut.id);
            }
          }
        }
      }
    }

    for (const id of windowAffected) {
      this.reconcileWindowEntity(store, id, fetched);
    }

    this.checkBudget();
  }

  private setPending(id: Eid, entry: PendingEntry | undefined) {
    const prev = this.pending.get(id);
    if (prev) {
      this.pendingBytes -= prev.bytes;
    }
    if (entry) {
      this.pending.set(id, entry);
      this.pendingBytes += entry.bytes;
    } else {
      this.pending.delete(id);
    }
  }

  private reconcileWindowEntity(
    store: Store,
    id: Eid,
    fetched: Map<Eid, Record<string, Data>>
  ) {
    const base = this.baseline.get(id);
    const live = this.liveEntries.get(id);
    const inWin =
      live !== undefined &&
      this.limit !== 0 &&
      this.rankInWindow(this.liveTree.rankOf(live));

    if (!base && !inWin) {
      this.setPending(id, undefined);
      this.sortKeyChanged.delete(id);
      return;
    }

    if (base && !inWin) {
      this.sortKeyChanged.delete(id);
      this.setPending(id, {
        bytes: 0,
        kind: 'left',
        oldLifetime: base.lifetime
      });
      return;
    }

    const components = this.readProjected(store, id, fetched);

    if (!base && inWin) {
      this.sortKeyChanged.delete(id);
      this.setPending(id, {
        bytes: mapPayloadBytes(components),
        components,
        kind: 'entered',
        lifetime: live!.lifetime,
        sortKey: live!.sortKey
      });
      return;
    }

    // Both base and inWin exist
    if (base!.lifetime !== live!.lifetime) {
      this.sortKeyChanged.delete(id);
      this.setPending(id, {
        bytes: mapPayloadBytes(components),
        components,
        kind: 'replaced',
        lifetime: live!.lifetime,
        oldLifetime: base!.lifetime,
        sortKey: live!.sortKey
      });
      return;
    }

    // Staying entity (same id and same lifetime)
    const skChanged = !this.sortKeysEqual(base!.sortKey, live!.sortKey);
    if (skChanged) {
      this.sortKeyChanged.add(id);
    } else {
      this.sortKeyChanged.delete(id);
    }

    const diff = diffComponents(
      this.plan.selectDefs,
      base!.components,
      components
    );
    if (Object.keys(diff).length > 0) {
      this.setPending(id, {
        bytes: mapPayloadBytes(diff),
        components,
        diff,
        kind: 'updated',
        lifetime: live!.lifetime,
        sortKey: live!.sortKey
      });
    } else {
      this.setPending(id, undefined);
    }
  }

  /**
   * Computes staying sort-key-changed entities involved in an ordering inversion,
   * in O((|K| + |entered|) log N) without scanning unmoved surviving entities.
   */
  private computeMoved(): QueryDeltaMoved[] {
    if (this.sortKeyChanged.size === 0 || this.plan.orderSpecs.length === 0) {
      return [];
    }

    const offset = this.offset;
    const end =
      this.limit === null
        ? this.liveTree.size
        : Math.min(this.liveTree.size, offset + this.limit);

    const kList: {
      base: BaselineEntry;
      id: Eid;
      lifetime: string;
      rank: number;
    }[] = [];

    for (const id of this.sortKeyChanged) {
      const live = this.liveEntries.get(id);
      const base = this.baseline.get(id);
      if (!live || !base || live.lifetime !== base.lifetime) {
        continue;
      }
      const rank = this.liveTree.rankOf(live);
      if (rank < offset || rank >= end) {
        continue;
      }
      kList.push({ base, id, lifetime: live.lifetime, rank });
    }

    if (kList.length === 0) {
      return [];
    }

    kList.sort((a, b) => a.rank - b.rank);
    const inverted = new Set<Eid>();
    const specs = this.plan.orderSpecs;

    // Check 1: inversions among elements of K itself
    let maxBase = kList[0]!.base;
    for (let i = 1; i < kList.length; i++) {
      const item = kList[i]!;
      if (this.compareBySortKey(specs, item.base, maxBase) < 0) {
        inverted.add(item.id);
      } else {
        maxBase = item.base;
      }
    }
    let minBase = kList.at(-1)!.base;
    for (let i = kList.length - 2; i >= 0; i--) {
      const item = kList[i]!;
      if (this.compareBySortKey(specs, item.base, minBase) > 0) {
        inverted.add(item.id);
      } else {
        minBase = item.base;
      }
    }

    const isUnmovedSurvivor = (entry: LiveEntry): BaselineEntry | undefined => {
      if (this.sortKeyChanged.has(entry.id)) {
        return undefined;
      }
      const base = this.baseline.get(entry.id);
      return base && base.lifetime === entry.lifetime ? base : undefined;
    };

    // Check 2a: nearest unmoved survivor U to the left of each k in K
    let lastLeftU: BaselineEntry | undefined;
    let prevRank = offset - 1;
    for (const item of kList) {
      for (let r = item.rank - 1; r > prevRank; r--) {
        const u = isUnmovedSurvivor(this.liveTree.at(r)!);
        if (u) {
          lastLeftU = u;
          break;
        }
      }
      if (lastLeftU && this.compareBySortKey(specs, item.base, lastLeftU) < 0) {
        inverted.add(item.id);
      }
      prevRank = item.rank;
    }

    // Check 2b: nearest unmoved survivor U to the right of each k in K
    let lastRightU: BaselineEntry | undefined;
    let nextRank = end;
    for (let i = kList.length - 1; i >= 0; i--) {
      const item = kList[i]!;
      for (let r = item.rank + 1; r < nextRank; r++) {
        const u = isUnmovedSurvivor(this.liveTree.at(r)!);
        if (u) {
          lastRightU = u;
          break;
        }
      }
      if (
        lastRightU &&
        this.compareBySortKey(specs, item.base, lastRightU) > 0
      ) {
        inverted.add(item.id);
      }
      nextRank = item.rank;
    }

    const moved: QueryDeltaMoved[] = [];
    for (const item of kList) {
      if (inverted.has(item.id)) {
        moved.push({
          id: item.id,
          index: item.rank - offset,
          lifetime: item.lifetime
        });
      }
    }
    return moved;
  }

  private checkBudget() {
    if (this.pendingBytes > this.maxBytes) {
      this.requireResync('overflow');
      return;
    }
    let count = this.pending.size;
    if (count <= this.maxChanges && this.sortKeyChanged.size > 0) {
      const moved = this.computeMoved();
      for (const m of moved) {
        if (!this.pending.has(m.id)) {
          count++;
        }
      }
    }
    if (count > this.maxChanges) {
      this.requireResync('overflow');
    }
  }

  pull(): QueryPullResult {
    if (this._status === 'disposed') {
      return { status: 'disposed' };
    }
    if (this._status === 'failed') {
      return {
        error: 'subscription_failed',
        errorKind: this.errorKind ?? 'Error',
        status: 'failed'
      };
    }
    const store = this.store!;
    if (store.transactions.busy) {
      return { status: 'busy' };
    }
    if (this._status === 'resync_required') {
      return { reason: this.resyncReason!, status: 'resync_required' };
    }

    const left: EntityIdentity[] = [];
    const entered: QueryDeltaEntered[] = [];
    const updated: QueryDeltaUpdated[] = [];
    const moved = this.computeMoved();

    for (const [id, entry] of this.pending) {
      switch (entry.kind) {
        case 'left':
          left.push({ id, lifetime: entry.oldLifetime });
          break;
        case 'entered': {
          const rank = this.liveTree.rankOf(this.liveEntries.get(id)!);
          entered.push({
            components: structuredClone(entry.components),
            id,
            index: rank - this.offset,
            lifetime: entry.lifetime
          });
          break;
        }
        case 'replaced': {
          const rank = this.liveTree.rankOf(this.liveEntries.get(id)!);
          left.push({ id, lifetime: entry.oldLifetime });
          entered.push({
            components: structuredClone(entry.components),
            id,
            index: rank - this.offset,
            lifetime: entry.lifetime
          });
          break;
        }
        case 'updated':
          updated.push({
            components: structuredClone(entry.diff),
            id,
            lifetime: entry.lifetime
          });
          break;
      }
    }

    left.sort((a, b) => a.id - b.id);
    entered.sort((a, b) => a.index - b.index);
    updated.sort((a, b) => a.id - b.id);

    // Advance baseline in O(|changed|)
    for (const [id, entry] of this.pending) {
      switch (entry.kind) {
        case 'left':
          this.baseline.delete(id);
          break;
        case 'entered':
        case 'replaced':
        case 'updated':
          this.baseline.set(id, {
            components: structuredClone(entry.components),
            id,
            lifetime: entry.lifetime,
            sortKey: entry.sortKey
          });
          break;
      }
    }
    for (const id of this.sortKeyChanged) {
      const base = this.baseline.get(id);
      const live = this.liveEntries.get(id);
      if (base && live && base.lifetime === live.lifetime) {
        base.sortKey = live.sortKey;
      }
    }

    this.pending.clear();
    this.sortKeyChanged.clear();
    this.pendingBytes = 0;

    return {
      delta: { entered, left, moved, updated },
      status: 'ok'
    };
  }

  resync(): QueryResyncResult {
    if (this._status === 'disposed') {
      return { status: 'disposed' };
    }
    if (this._status === 'failed') {
      return {
        error: 'subscription_failed',
        errorKind: this.errorKind ?? 'Error',
        status: 'failed'
      };
    }
    const store = this.store!;
    if (store.transactions.busy) {
      return { status: 'busy' };
    }

    // Build replacement baseline completely before mutating handle state.
    const built = this.buildBaseline(store);
    this.installBaseline(built);
    this._status = 'active';
    this.resyncReason = undefined;
    return { items: built.items, status: 'ok' };
  }

  handle(): QuerySubscription {
    const self = this;
    return {
      dispose: () => self.disposeInternal(),
      pull: () => self.pull(),
      resync: () => self.resync(),
      get status() {
        return self.status;
      }
    };
  }
}

const checkStringList = (value: unknown, label: string): string[] => {
  if (!Array.isArray(value) || value.some(v => typeof v !== 'string')) {
    throw new TypeError(`Invalid subscription ${label}: expected string array`);
  }
  return [...value];
};

const snapshotCondition = (c: Condition): Condition => {
  if (!Array.isArray(c)) {
    throw new TypeError(`Unknown query condition: ${JSON.stringify(c)}`);
  }
  if (c.length === 3) {
    return [c[0], c[1], structuredClone(c[2])] as Condition;
  }
  if (c.length === 4) {
    return [c[0], c[1], c[2], structuredClone(c[3])] as Condition;
  }
  return [...c] as unknown as Condition;
};

const snapshotOrder = (o: Order): Order => {
  if (!Array.isArray(o)) {
    throw new TypeError(`Unknown query order: ${JSON.stringify(o)}`);
  }
  return [...o] as unknown as Order;
};

const validateOptions = (options: QuerySubscriptionOptions) => {
  if (typeof options !== 'object' || options === null) {
    throw new TypeError('Invalid subscription options');
  }
  const offset = options.offset === undefined ? 0 : options.offset;
  const maxChanges =
    options.maxChanges === undefined ? 1000 : options.maxChanges;
  const maxBytes =
    options.maxBytes === undefined ? 1_048_576 : options.maxBytes;

  if (!validNonNegInt(offset)) {
    throw new TypeError(`Invalid subscription offset: ${String(offset)}`);
  }
  let limit: number | null = null;
  if (options.limit !== undefined) {
    if (!validNonNegInt(options.limit) || offset + options.limit > MAX_SAFE) {
      throw new TypeError(
        `Invalid subscription limit: ${String(options.limit)}`
      );
    }
    limit = options.limit;
  }
  if (!validNonNegInt(maxChanges) || maxChanges < 1) {
    throw new TypeError(
      `Invalid subscription maxChanges: ${String(maxChanges)}`
    );
  }
  if (!validNonNegInt(maxBytes)) {
    throw new TypeError(`Invalid subscription maxBytes: ${String(maxBytes)}`);
  }
  const rawSelect =
    options.select === undefined
      ? []
      : checkStringList(options.select, 'select');

  if (options.with !== undefined && !Array.isArray(options.with)) {
    throw new TypeError('Invalid subscription with: expected string array');
  }
  if (options.where !== undefined && !Array.isArray(options.where)) {
    throw new TypeError('Invalid subscription where: expected array');
  }
  if (options.orderBy !== undefined && !Array.isArray(options.orderBy)) {
    throw new TypeError('Invalid subscription orderBy: expected array');
  }
  if (options.eids !== undefined && !Array.isArray(options.eids)) {
    throw new TypeError('Invalid subscription eids: expected array');
  }

  // Snapshot all caller-owned arrays and nested operands so the query stays fixed.
  const rawQuery: QueryOptions = {
    ...(options.eids !== undefined ? { eids: [...options.eids] } : {}),
    ...(options.orderBy !== undefined
      ? { orderBy: options.orderBy.map(snapshotOrder) }
      : {}),
    ...(options.where !== undefined
      ? { where: options.where.map(snapshotCondition) }
      : {}),
    ...(options.with !== undefined ? { with: [...options.with] } : {})
  };
  return { limit, maxBytes, maxChanges, offset, rawQuery, rawSelect };
};

/** @internal Shared lazy deletion closure helper for StoreTransactions */
export const createDeletionClosure = (store: Store, id: Eid) => {
  let cached: DeletionClosure | undefined;
  return () => (cached ??= collectDeletionClosure(store, id));
};

/**
 * Subscribe to a Store query and optional projected Components, returning
 * detached initial items and a handle for pulling coalesced committed deltas.
 * Accepts a `Store` or a TypeScript `World` (reading committed Store state only).
 */
export const subscribeQuery = (
  source: Store | { store: Store },
  options: QuerySubscriptionOptions = {}
): QuerySubscribeResult => {
  const store = 'store' in source ? source.store : source;
  if (store.transactions.busy) {
    return { status: 'busy' };
  }
  const { limit, maxBytes, maxChanges, offset, rawQuery, rawSelect } =
    validateOptions(options);
  const sub = new QuerySubscriptionState(
    store,
    rawQuery,
    rawSelect,
    offset,
    limit,
    maxChanges,
    maxBytes
  );
  const items = sub.init();
  return {
    items,
    status: 'ok',
    subscription: sub.handle()
  };
};
