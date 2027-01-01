// Trace-returning interpreter for Store corpus cases (corpus/README.md).
// Used by the TypeScript corpus test suites (conformance.ts) and by
// cross-language conformance workers (tools/conformance/).
import {
  inspectChanges,
  inspectClocks,
  inspectDefinitions,
  inspectEntities,
  inspectEntity,
  inspectReferences,
  inspectSchedules,
  startRecording,
  type Page,
  type Recording,
  type RecordingEntry,
  type ReferenceDirection
} from '../../inspect';
import {
  StoreError,
  advanceEntityIdFloor,
  armSystems,
  begin,
  commit,
  component,
  components,
  createEntity,
  define,
  defineCollection,
  deleteEntity,
  discardChanges,
  dueSystems,
  ensureEntity,
  entities,
  exists,
  get,
  hostCollections,
  hostCount,
  hostDelete,
  hostGet,
  hostPut,
  hostScan,
  nextDue,
  put,
  putMany,
  query,
  release,
  remove,
  rollback,
  rollbackTo,
  runSystem,
  savepoint,
  select,
  subscribeQuery,
  takeChanges,
  type ChangeSetEntry,
  type ColumnInput,
  type Condition,
  type HostKey,
  type HostKeyType,
  type HostScanOptions,
  type OnDelete,
  type Order,
  type QueryDelta,
  type QueryOptions,
  type QuerySubscription,
  type QuerySubscriptionItem,
  type QuerySubscriptionOptions,
  type Store,
  type System
} from '../../store';
import { identity } from '../../store/identity';
import { colEqual } from '../../store/query-eval';

export type ComponentSpec = { columns: ColumnInput[]; name: string };

export type EntitySpec = {
  components?: Record<string, unknown>;
  id: string;
};

export type StoreCaseSpec = {
  components?: ComponentSpec[];
  entities?: EntitySpec[];
};

export type StoreOpCase = {
  expect?: [string, string, string, unknown][];
  name?: string;
  ops: unknown[][];
};

export type SystemDefSpec = {
  every: number;
  name: string;
  query: Record<string, unknown>;
  select?: string[];
};

export type SystemCaseSpec = StoreCaseSpec & {
  systems: SystemDefSpec[];
};

export type TraceEntry =
  { error: string; status: 'error' } | { status: 'ok'; value: unknown };

export type CanonicalColumn = {
  case_insensitive: boolean;
  default: unknown;
  index: boolean;
  name: string;
  on_delete: OnDelete;
  optional: boolean;
  type: ColumnInput['type'];
  unique: boolean;
};

export type CanonicalDefinition = {
  columns: CanonicalColumn[];
  name: string;
};

export type CommittedState = {
  changes: ChangeSetEntry[];
  definitions: CanonicalDefinition[];
  entities: [number, Record<string, unknown>][];
  host_collections: Record<string, HostKeyType>;
  host_items: Record<string, [HostKey, unknown][]>;
  in_transaction: boolean;
};

export type StoreTrace = {
  committed: CommittedState;
  entries: TraceEntry[];
  ids: Record<string, number>;
  lifetimes: Record<string, string>;
};

type SubEntry = {
  client: QuerySubscriptionItem[];
  opts: QuerySubscriptionOptions;
  sub: QuerySubscription;
};

export type RunnerContext = {
  ids: Map<string, number>;
  lifetimes: Map<string, string>;
  recordings: Map<string, Recording<RecordingEntry>>;
  store: Store;
  subscriptions: Map<string, SubEntry>;
  systems?: Map<string, System<undefined, unknown>>;
};

/** `{"$ref": label}` anywhere becomes that entity's id (or numeric id as-is) */
export const resolveRefs = (v: unknown, ids: Map<string, number>): unknown => {
  if (Array.isArray(v)) {
    return v.map(x => resolveRefs(x, ids));
  }
  if (v && typeof v === 'object') {
    const o = v as Record<string, unknown>;
    if (typeof o.$ref === 'number') {
      return o.$ref;
    }
    if (typeof o.$ref === 'string') {
      const id = ids.get(o.$ref);
      if (id === undefined) {
        throw new Error(`Unknown label ${o.$ref}`);
      }
      return id;
    }
    return Object.fromEntries(
      Object.entries(o).map(([k, x]) => [k, resolveRefs(x, ids)])
    );
  }
  return v;
};

const resolveEid = (labelOrId: unknown, ids: Map<string, number>): number => {
  if (typeof labelOrId === 'number') {
    return labelOrId;
  }
  if (typeof labelOrId === 'string') {
    const id = ids.get(labelOrId);
    if (id === undefined) {
      throw new Error(`Unknown label ${labelOrId}`);
    }
    return id;
  }
  return labelOrId as number;
};

const requireSystem = (
  systems: Map<string, System<undefined, unknown>> | undefined,
  name: string
): System<undefined, unknown> => {
  const found = systems?.get(name);
  if (!found) {
    throw new Error(`Unknown system ${name}`);
  }
  return found;
};

const requireRecording = (
  recordings: Map<string, Recording<RecordingEntry>>,
  name: string
): Recording<RecordingEntry> => {
  const found = recordings.get(name);
  if (!found) {
    throw new Error(`Unknown recording ${name}`);
  }
  return found;
};

const requireSubscription = (
  subscriptions: Map<string, SubEntry>,
  name: string
): SubEntry => {
  const found = subscriptions.get(name);
  if (!found) {
    throw new Error(`Unknown subscription ${name}`);
  }
  return found;
};

const subscriptionOptions = (
  raw: Record<string, unknown>,
  ids: Map<string, number>
): QuerySubscriptionOptions => {
  const resolved = resolveRefs(raw, ids) as Record<string, unknown>;
  const q = queryOptions(resolved, ids);
  return {
    ...q,
    ...(resolved.select !== undefined
      ? { select: resolved.select as string[] }
      : {}),
    ...(resolved.max_changes !== undefined
      ? { maxChanges: resolved.max_changes as number }
      : {}),
    ...(resolved.max_bytes !== undefined
      ? { maxBytes: resolved.max_bytes as number }
      : {})
  };
};

const freshQueryItems = (
  store: Store,
  opts: QuerySubscriptionOptions
): QuerySubscriptionItem[] => {
  const selectNames = opts.select ?? [];
  const all = select(store, selectNames, {
    ...(opts.eids !== undefined ? { eids: opts.eids } : {}),
    ...(opts.orderBy !== undefined ? { orderBy: opts.orderBy } : {}),
    ...(opts.where !== undefined ? { where: opts.where } : {}),
    ...(opts.with !== undefined ? { with: opts.with } : {})
  });
  const offset = opts.offset ?? 0;
  const end = opts.limit === undefined ? all.length : offset + opts.limit;
  return all.slice(offset, end).map(([id, data]) => ({
    components: structuredClone(data),
    ...identity(store, id)
  }));
};

const applyDeltaToClient = (
  client: readonly QuerySubscriptionItem[],
  delta: QueryDelta
): { items: QuerySubscriptionItem[]; ok: boolean } => {
  const removeKeys = new Set<string>();
  for (const l of delta.left) {
    removeKeys.add(`${l.id}:${l.lifetime}`);
  }
  const movedByKey = new Map<string, QuerySubscriptionItem>();
  for (const m of delta.moved) {
    removeKeys.add(`${m.id}:${m.lifetime}`);
  }

  let removedCount = 0;
  const kept: QuerySubscriptionItem[] = [];
  for (const item of client) {
    const key = `${item.id}:${item.lifetime}`;
    if (removeKeys.has(key)) {
      removedCount++;
      if (
        delta.moved.some(m => m.id === item.id && m.lifetime === item.lifetime)
      ) {
        movedByKey.set(key, structuredClone(item));
      }
    } else {
      kept.push(structuredClone(item));
    }
  }
  if (removedCount !== removeKeys.size) {
    return { items: kept, ok: false };
  }

  const inserts: { index: number; item: QuerySubscriptionItem }[] = [];
  for (const e of delta.entered) {
    inserts.push({
      index: e.index,
      item: {
        components: structuredClone(e.components),
        id: e.id,
        lifetime: e.lifetime
      }
    });
  }
  for (const m of delta.moved) {
    const prev = movedByKey.get(`${m.id}:${m.lifetime}`);
    if (!prev) {
      return { items: kept, ok: false };
    }
    inserts.push({ index: m.index, item: prev });
  }
  inserts.sort((a, b) => a.index - b.index);
  for (const { index, item } of inserts) {
    if (index < 0 || index > kept.length) {
      return { items: kept, ok: false };
    }
    kept.splice(index, 0, item);
  }

  const byKey = new Map(kept.map(it => [`${it.id}:${it.lifetime}`, it]));
  for (const u of delta.updated) {
    const target = byKey.get(`${u.id}:${u.lifetime}`);
    if (!target) {
      return { items: kept, ok: false };
    }
    for (const [comp, val] of Object.entries(u.components)) {
      if (val === null) {
        delete target.components[comp];
      } else {
        target.components[comp] = structuredClone(val);
      }
    }
  }
  return { items: kept, ok: true };
};

const itemsEqual = (
  store: Store,
  a: readonly QuerySubscriptionItem[],
  b: readonly QuerySubscriptionItem[]
): boolean => {
  if (a.length !== b.length) {
    return false;
  }
  for (let i = 0; i < a.length; i++) {
    const x = a[i]!;
    const y = b[i]!;
    if (x.id !== y.id || x.lifetime !== y.lifetime) {
      return false;
    }
    const keysA = Object.keys(x.components).sort();
    const keysB = Object.keys(y.components).sort();
    if (
      keysA.length !== keysB.length ||
      keysA.some((k, idx) => k !== keysB[idx])
    ) {
      return false;
    }
    for (const compName of keysA) {
      const def = store.components.get(compName);
      if (!def) {
        return false;
      }
      const dataA = x.components[compName]!;
      const dataB = y.components[compName]!;
      if (
        !def.columns.every(col =>
          colEqual(col, dataA[col.name], dataB[col.name])
        )
      ) {
        return false;
      }
    }
  }
  return true;
};

// Spec columns use the stored JSON's snake_case option names
const columnOf = (c: Record<string, unknown>): ColumnInput => ({
  caseInsensitive: c.case_insensitive as boolean | undefined,
  default: c.default,
  index: c.index as boolean | undefined,
  name: c.name as string,
  onDelete: c.on_delete as ColumnInput['onDelete'],
  optional: c.optional as boolean | undefined,
  type: c.type as ColumnInput['type'],
  unique: c.unique as boolean | undefined
});

export const componentFromSpec = (c: ComponentSpec) =>
  component(
    c.name,
    c.columns.map(col => columnOf(col as Record<string, unknown>))
  );

export const queryOptions = (
  q: Record<string, unknown>,
  ids: Map<string, number>
): QueryOptions & { offset?: number } => ({
  ...(q.with ? { with: q.with as string[] } : {}),
  ...(q.where ? { where: q.where as Condition[] } : {}),
  ...(q.eids
    ? {
        eids: (q.eids as (number | string)[]).map(label =>
          typeof label === 'number' ? label : (ids.get(label) ?? -1)
        )
      }
    : {}),
  ...(q.order_by ? { orderBy: q.order_by as Order[] } : {}),
  ...(q.limit !== undefined ? { limit: q.limit as number } : {}),
  ...(q.offset !== undefined ? { offset: q.offset as number } : {})
});

export const buildStore = (
  store: Store,
  spec: StoreCaseSpec
): RunnerContext => {
  for (const c of spec.components ?? []) {
    define(store, componentFromSpec(c));
  }
  const ids = new Map<string, number>();
  for (const e of spec.entities ?? []) {
    ids.set(e.id, createEntity(store));
  }
  for (const e of spec.entities ?? []) {
    for (const [name, data] of Object.entries(e.components ?? {})) {
      put(
        store,
        ids.get(e.id)!,
        name,
        resolveRefs(data, ids) as Record<string, unknown>
      );
    }
  }
  return {
    ids,
    lifetimes: new Map(),
    recordings: new Map(),
    store,
    subscriptions: new Map()
  };
};

// Must match the Errors table in spec/store.md#errors and `@shared_error_codes`
// in impl/elixir/odgn_ecs/test/support/conformance_runner.exs (Elixir also
// lists `busy` and `argument_error` there because its `err/1` helper handles
// all error tuples, whereas TypeScript maps `TypeError` and `busy` separately).
const SHARED_ERROR_CODES = new Set([
  'authority_required',
  'constraint',
  'dangling_reference',
  'incompatible_change',
  'invalid_component',
  'invalid_format',
  'invalid_transaction',
  'invalid_value',
  'lossy_transfer',
  'missing_value',
  'newer_format',
  'referenced',
  'reserved_column',
  'unavailable_backend',
  'uncommitted_transaction',
  'unknown_collection',
  'unknown_component',
  'unknown_entity',
  'unknown_property'
]);

// Wrap only the Store / Inspect call itself so interpreter mistakes outside
// the library call (such as missing test labels or systems) are never hidden
// as `argument_error`.
const callStore = (fn: () => unknown): TraceEntry => {
  try {
    return { status: 'ok', value: fn() };
  } catch (error) {
    if (error instanceof StoreError) {
      return {
        error: SHARED_ERROR_CODES.has(error.code) ? error.code : 'other',
        status: 'error'
      };
    }
    if (error instanceof TypeError) {
      return { error: 'argument_error', status: 'error' };
    }
    throw error;
  }
};

const execOp = (context: RunnerContext, op: unknown[]): TraceEntry => {
  const { ids, lifetimes, recordings, store, subscriptions, systems } = context;
  const [kind, a, b, c] = op as [string, string, string, unknown];
  const eid = () => resolveEid(a, ids);

  if (kind === 'fails') {
    return execOp(context, b as unknown as unknown[]);
  }

  switch (kind) {
    case 'import': {
      const id = op[2] as number;
      const entry = callStore(() => {
        ensureEntity(store, id);
        return id;
      });
      if (entry.status === 'ok') {
        ids.set(a, id);
      }
      return entry;
    }
    case 'advance_entity_id_floor': {
      const floor = op[1] as number;
      return callStore(() => {
        advanceEntityIdFloor(store, floor);
        return null;
      });
    }
    case 'eid':
      return { status: 'ok', value: eid() };
    case 'create': {
      const entry = callStore(() => createEntity(store));
      if (entry.status === 'ok') {
        ids.set(a, entry.value as number);
      }
      return entry;
    }
    case 'define': {
      const spec = a as unknown as ComponentSpec;
      return callStore(() => {
        define(store, componentFromSpec(spec));
        return null;
      });
    }
    case 'put': {
      const target = eid();
      const data = resolveRefs(c, ids) as Record<string, unknown>;
      return callStore(() => {
        put(store, target, b, data);
        return null;
      });
    }
    case 'put_many': {
      const rows = (b as unknown as [number | string, unknown][]).map(
        ([label, data]) =>
          [
            resolveEid(label, ids),
            resolveRefs(data, ids) as Record<string, unknown>
          ] as const
      );
      return callStore(() => {
        putMany(store, a, rows);
        return null;
      });
    }
    case 'remove': {
      const target = eid();
      return callStore(() => {
        remove(store, target, b);
        return null;
      });
    }
    case 'delete': {
      const target = eid();
      return callStore(() => {
        deleteEntity(store, target);
        return null;
      });
    }
    case 'get': {
      const target = eid();
      return callStore(() => get(store, target, b) ?? null);
    }
    case 'exists': {
      const target = eid();
      return callStore(() => exists(store, target));
    }
    case 'entities':
      return callStore(() => entities(store));
    case 'query': {
      const q = resolveRefs(a, ids) as Record<string, unknown>;
      const opts = queryOptions(q, ids);
      const selected = q.select as string[] | undefined;
      return callStore(() =>
        selected !== undefined
          ? select(store, selected, opts)
          : query(store, opts)
      );
    }
    case 'discard_changes':
      return callStore(() => {
        discardChanges(store);
        return null;
      });
    case 'changes':
      return callStore(() => takeChanges(store));
    case 'begin':
      return callStore(() => {
        begin(store);
        return null;
      });
    case 'commit':
      return callStore(() => {
        commit(store);
        return null;
      });
    case 'rollback':
      return callStore(() => {
        rollback(store);
        return null;
      });
    case 'savepoint':
      return callStore(() => {
        savepoint(store, a);
        return null;
      });
    case 'release':
      return callStore(() => {
        release(store, a);
        return null;
      });
    case 'rollback_to':
      return callStore(() => {
        rollbackTo(store, a);
        return null;
      });
    case 'host_define':
      return callStore(() => {
        defineCollection(store, a, b as HostKeyType);
        return null;
      });
    case 'host_collections':
      return callStore(() => Object.fromEntries(hostCollections(store)));
    case 'host_put': {
      const value = resolveRefs(c, ids);
      return callStore(() => {
        hostPut(store, a, b as unknown as HostKey, value);
        return null;
      });
    }
    case 'host_delete':
      return callStore(() => {
        hostDelete(store, a, b as unknown as HostKey);
        return null;
      });
    case 'host_get':
      return callStore(() => {
        const value = hostGet(store, a, b as unknown as HostKey);
        return value === undefined ? 'missing' : { value };
      });
    case 'host_scan':
      return callStore(() =>
        hostScan(store, a, b as unknown as HostScanOptions)
      );
    case 'host_count':
      return callStore(() => hostCount(store, a));
    case 'inspect_lifetime': {
      const target = eid();
      const entry = callStore(() => inspectEntity(store, target));
      if (entry.status !== 'ok') {
        return entry;
      }
      const result = entry.value as ReturnType<typeof inspectEntity>;
      if (result.status !== 'ok') {
        return { error: result.status, status: 'error' };
      }
      if (!result.value) {
        return { status: 'ok', value: null };
      }
      const { id, lifetime } = result.value;
      const listed = inspectEntities(store, { eids: [target] });
      const sameAsQuery =
        listed.status === 'ok' &&
        listed.value.length === 1 &&
        listed.value[0]!.id === id &&
        listed.value[0]!.lifetime === lifetime;
      const uniqueForName = [...lifetimes.entries()].every(
        ([seen, previous]) => seen === b || previous !== lifetime
      );
      let matchesName = true;
      if (lifetimes.has(b)) {
        matchesName = lifetime === lifetimes.get(b);
      } else {
        lifetimes.set(b, lifetime);
      }
      return {
        status: 'ok',
        value: {
          id,
          matches_name: matchesName,
          same_as_query: sameAsQuery,
          unique_for_name: uniqueForName
        }
      };
    }
    case 'inspect_entity': {
      const target = eid();
      const entry = callStore(() => inspectEntity(store, target));
      if (entry.status !== 'ok') {
        return entry;
      }
      const result = entry.value as ReturnType<typeof inspectEntity>;
      if (result.status !== 'ok') {
        return { error: result.status, status: 'error' };
      }
      return { status: 'ok', value: result.value?.components ?? null };
    }
    case 'inspect_definitions': {
      const q = resolveRefs(a, ids) as Record<string, unknown>;
      const opts = queryOptions(q, ids);
      const entry = callStore(() => inspectDefinitions(store, opts));
      if (entry.status !== 'ok') {
        return entry;
      }
      const result = entry.value as ReturnType<typeof inspectDefinitions>;
      if (result.status !== 'ok') {
        return { error: result.status, status: 'error' };
      }
      return { status: 'ok', value: result.value.map(d => d.name) };
    }
    case 'inspect_entities': {
      const q = resolveRefs(a, ids) as Record<string, unknown>;
      const opts = queryOptions(q, ids);
      const entry = callStore(() => inspectEntities(store, opts));
      if (entry.status !== 'ok') {
        return entry;
      }
      const result = entry.value as ReturnType<typeof inspectEntities>;
      if (result.status !== 'ok') {
        return { error: result.status, status: 'error' };
      }
      return { status: 'ok', value: result.value.map(e => e.id) };
    }
    case 'inspect_references': {
      const target = eid();
      const entry = callStore(() =>
        inspectReferences(store, target, b as ReferenceDirection, c as Page)
      );
      if (entry.status !== 'ok') {
        return entry;
      }
      const result = entry.value as ReturnType<typeof inspectReferences>;
      if (result.status !== 'ok') {
        return { error: result.status, status: 'error' };
      }
      const matchesEndpoint = (endpoint: {
        id: number;
        lifetime: string | null;
      }) => {
        if (endpoint.lifetime === null) {
          return false;
        }
        const entity = inspectEntity(store, endpoint.id);
        return (
          entity.status === 'ok' &&
          entity.value !== null &&
          entity.value.id === endpoint.id &&
          entity.value.lifetime === endpoint.lifetime
        );
      };
      return {
        status: 'ok',
        value: result.value.map(row => ({
          component: row.component,
          holder_id: row.holder.id,
          holder_ok: matchesEndpoint(row.holder),
          on_delete: row.onDelete,
          pending_ok: !row.componentPending && !row.targetPendingDeletion,
          property: row.property,
          target_id: row.target.id,
          target_ok: matchesEndpoint(row.target)
        }))
      };
    }
    case 'inspect_changes': {
      const page = op[1] as Page;
      const entry = callStore(() => inspectChanges(store, page));
      if (entry.status !== 'ok') {
        return entry;
      }
      const result = entry.value as ReturnType<typeof inspectChanges>;
      if (result.status !== 'ok') {
        return { error: result.status, status: 'error' };
      }
      return {
        status: 'ok',
        value: result.value.map(item => [
          item.id,
          item.component,
          item.kind,
          item.data,
          item.lifetime
        ])
      };
    }
    case 'start_recording': {
      const opts = op[2] as {
        max_bytes?: number;
        max_matched_ids?: number;
        max_records?: number;
        previous?: boolean;
        systems?: boolean;
      };
      const entry = callStore(() =>
        startRecording(store, {
          maxBytes: opts.max_bytes,
          maxMatchedIds: opts.max_matched_ids,
          maxRecords: opts.max_records,
          previous: opts.previous,
          systems: opts.systems
        })
      );
      if (entry.status !== 'ok') {
        return entry;
      }
      const result = entry.value as ReturnType<typeof startRecording>;
      if (result.status !== 'ok') {
        return { error: result.status, status: 'error' };
      }
      recordings.set(a, result.value);
      return { status: 'ok', value: null };
    }
    case 'detach': {
      const rec = requireRecording(recordings, a);
      return callStore(() => {
        rec.detach();
        return null;
      });
    }
    case 'execution_log': {
      const rec = requireRecording(recordings, a);
      const after = op[2] as number;
      const entry = callStore(() => rec.read({ after }));
      if (entry.status !== 'ok') {
        return entry;
      }
      const page = entry.value as ReturnType<Recording<RecordingEntry>['read']>;
      const rows = page.records.map(record => {
        const { sequence, type } = record;
        switch (record.type) {
          case 'system': {
            const matches = record.matches?.map(match => {
              const label = [...ids].find(([, id]) => match.id === id)?.[0];
              return {
                label: label ?? null,
                lifetime_ok:
                  label !== undefined && match.lifetime === lifetimes.get(label)
              };
            });
            return {
              at: record.at,
              context: record.context,
              matched: record.matched,
              matches: matches ?? null,
              name: record.name ?? null,
              omitted: record.omitted,
              sequence,
              time_source: record.timeSource,
              transactional: record.transactional,
              type
            };
          }
          case 'outcome':
            return {
              duration_ok:
                Number.isFinite(record.durationMs) && record.durationMs >= 0,
              execution: record.execution,
              outcome: record.outcome,
              sequence,
              type
            };
          case 'transaction':
            return {
              commit: record.commit,
              execution: record.execution,
              outcome: record.outcome,
              sequence,
              type
            };
          case 'change':
            return {
              commit: record.commit,
              component: record.component,
              sequence,
              type
            };
        }
      });
      return { status: 'ok', value: { rows, status: page.status } };
    }
    case 'recording': {
      const rec = requireRecording(recordings, a);
      const opts = op[2] as { after?: number; limit?: number };
      return callStore(() => rec.read(opts));
    }
    case 'subscribe': {
      const name = a;
      const rawOpts = (op[2] ?? {}) as Record<string, unknown>;
      const entry = callStore(() => {
        const opts = subscriptionOptions(rawOpts, ids);
        return { opts, result: subscribeQuery(store, opts) };
      });
      if (entry.status !== 'ok') {
        return entry;
      }
      const { opts, result } = entry.value as {
        opts: QuerySubscriptionOptions;
        result: ReturnType<typeof subscribeQuery>;
      };
      if (result.status !== 'ok') {
        return { error: result.status, status: 'error' };
      }
      const fresh = freshQueryItems(store, opts);
      subscriptions.set(name, {
        client: structuredClone(result.items),
        opts,
        sub: result.subscription
      });
      return {
        status: 'ok',
        value: {
          items: result.items,
          matches_fresh: itemsEqual(store, result.items, fresh)
        }
      };
    }
    case 'pull_subscription': {
      const entry = requireSubscription(subscriptions, a);
      return callStore(() => {
        const result = entry.sub.pull();
        if (result.status !== 'ok') {
          return result;
        }
        const applied = applyDeltaToClient(entry.client, result.delta);
        entry.client = applied.items;
        const fresh = freshQueryItems(store, entry.opts);
        return {
          delta: result.delta,
          matches_fresh: applied.ok && itemsEqual(store, applied.items, fresh),
          status: 'ok'
        };
      });
    }
    case 'resync_subscription': {
      const entry = requireSubscription(subscriptions, a);
      return callStore(() => {
        const result = entry.sub.resync();
        if (result.status !== 'ok') {
          return result;
        }
        entry.client = structuredClone(result.items);
        const fresh = freshQueryItems(store, entry.opts);
        return {
          items: result.items,
          matches_fresh: itemsEqual(store, result.items, fresh),
          status: 'ok'
        };
      });
    }
    case 'dispose_subscription': {
      const entry = requireSubscription(subscriptions, a);
      return callStore(() => {
        entry.sub.dispose();
        return null;
      });
    }
    case 'inspect_busy': {
      const target = eid();
      return callStore(() => [
        startRecording(store, { maxRecords: 0 }).status,
        inspectChanges(store, { offset: -1 }).status,
        inspectClocks(store).status,
        inspectSchedules(store, [], 'caller', { limit: -1 }).status,
        inspectReferences(store, target, 'incoming').status,
        inspectReferences(store, target, 'outgoing', { limit: -1 }).status,
        inspectEntity(store, target).status,
        inspectEntities(store).status,
        inspectDefinitions(store).status,
        inspectDefinitions(store, { limit: -1 }).status,
        inspectEntities(store, { offset: -1 }).status
      ]);
    }
    case 'inspect_schedules': {
      const list = (a as unknown as string[]).map(name =>
        requireSystem(systems, name)
      );
      const timeSource = b as 'caller' | 'engine';
      const entry = callStore(() =>
        inspectSchedules(store, list, timeSource, c as Page)
      );
      if (entry.status !== 'ok') {
        return entry;
      }
      const result = entry.value as ReturnType<typeof inspectSchedules>;
      if (result.status !== 'ok') {
        return { error: result.status, status: 'error' };
      }
      return {
        status: 'ok',
        value: result.value.map(item => ({
          every: item.every,
          name: item.name,
          next_due: item.nextDue,
          recorded_at: item.recordedAt,
          time_source: item.timeSource
        }))
      };
    }
    case 'arm': {
      const list = (a as unknown as string[]).map(name =>
        requireSystem(systems, name)
      );
      return callStore(() => {
        armSystems(store, list, b as unknown as number);
        return null;
      });
    }
    case 'due': {
      const list = (a as unknown as string[]).map(name =>
        requireSystem(systems, name)
      );
      return callStore(() =>
        dueSystems(store, list, b as unknown as number).map(s => s.name)
      );
    }
    case 'next_due': {
      const list = (a as unknown as string[]).map(name =>
        requireSystem(systems, name)
      );
      return callStore(() => nextDue(store, list) ?? null);
    }
    case 'run': {
      const sys = requireSystem(systems, a);
      return callStore(
        () =>
          runSystem(store, sys, b as unknown as number, undefined) as (
            [number, unknown] | number
          )[]
      );
    }
    default:
      throw new Error(`Unknown op ${kind}`);
  }
};

export const snapshotCommitted = (store: Store): CommittedState => {
  const inTransaction = store.backend.inTransaction();
  if (inTransaction) {
    rollback(store);
  }
  const defs: CanonicalDefinition[] = [...store.components.values()]
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    .map(c => ({
      columns: c.columns.map(col => ({
        case_insensitive: col.caseInsensitive,
        default: col.default,
        index: col.index,
        name: col.name,
        on_delete: col.onDelete,
        optional: col.optional,
        type: col.type,
        unique: col.unique
      })),
      name: c.name
    }));
  const ents: [number, Record<string, unknown>][] = entities(store).map(id => [
    id,
    components(store, id)
  ]);
  const changes = takeChanges(store);
  const collectionEntries = [...hostCollections(store).entries()].sort(
    ([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)
  );
  const collections = Object.fromEntries(collectionEntries);
  const items = Object.fromEntries(
    collectionEntries.map(([name]) => [name, hostScan(store, name)])
  );
  return {
    changes,
    definitions: defs,
    entities: ents,
    host_collections: collections,
    host_items: items,
    in_transaction: inTransaction
  };
};

export const runStoreCase = (
  store: Store,
  spec: StoreCaseSpec,
  testCase: StoreOpCase
): StoreTrace => {
  const context = buildStore(store, spec);
  takeChanges(store);
  const entries = testCase.ops.map(op => execOp(context, op));
  const committed = snapshotCommitted(store);
  return {
    committed,
    entries,
    ids: Object.fromEntries(context.ids),
    lifetimes: Object.fromEntries(context.lifetimes)
  };
};

export const runSystemCase = (
  store: Store,
  spec: SystemCaseSpec,
  testCase: StoreOpCase
): StoreTrace => {
  const context = buildStore(store, spec);
  const { ids } = context;
  context.systems = new Map<string, System<undefined, unknown>>(
    spec.systems.map(s => [
      s.name,
      {
        every: s.every,
        name: s.name,
        query: queryOptions(resolveRefs(s.query, ids) as never, ids),
        run: matched => matched,
        ...(s.select ? { select: s.select } : {})
      }
    ])
  );
  const entries = testCase.ops.map(op => execOp(context, op));
  const committed = snapshotCommitted(store);
  return {
    committed,
    entries,
    ids: Object.fromEntries(context.ids),
    lifetimes: Object.fromEntries(context.lifetimes)
  };
};
