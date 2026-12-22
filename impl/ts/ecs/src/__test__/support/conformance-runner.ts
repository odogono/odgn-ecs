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
  takeChanges,
  type ChangeSetEntry,
  type ColumnInput,
  type Condition,
  type HostKey,
  type HostKeyType,
  type HostScanOptions,
  type OnDelete,
  type Order,
  type QueryOptions,
  type Store,
  type System
} from '../../store';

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

export type TraceStep =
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
  ids: Record<string, number>;
  lifetimes: Record<string, string>;
  steps: TraceStep[];
};

export type RunnerContext = {
  ids: Map<string, number>;
  lifetimes: Map<string, string>;
  recordings: Map<string, Recording<RecordingEntry>>;
  store: Store;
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
    store
  };
};

const classifyError = (error: unknown): TraceStep => {
  if (error instanceof StoreError) {
    return { error: error.code, status: 'error' };
  }
  if (error instanceof TypeError) {
    return { error: 'argument_error', status: 'error' };
  }
  throw error;
};

const execOp = (context: RunnerContext, op: unknown[]): TraceStep => {
  const { ids, lifetimes, store, systems } = context;
  const [kind, a, b, c] = op as [string, string, string, unknown];
  const eid = () => resolveEid(a, ids);

  if (kind === 'fails') {
    return execOp(context, b as unknown as unknown[]);
  }

  try {
    switch (kind) {
      case 'import': {
        const id = op[2] as number;
        ensureEntity(store, id);
        ids.set(a, id);
        return { status: 'ok', value: id };
      }
      case 'advance_entity_id_floor':
        advanceEntityIdFloor(store, op[1] as number);
        return { status: 'ok', value: null };
      case 'eid':
        return { status: 'ok', value: eid() };
      case 'create': {
        const id = createEntity(store);
        ids.set(a, id);
        return { status: 'ok', value: id };
      }
      case 'define':
        define(store, componentFromSpec(a as unknown as ComponentSpec));
        return { status: 'ok', value: null };
      case 'put':
        put(store, eid(), b, resolveRefs(c, ids) as Record<string, unknown>);
        return { status: 'ok', value: null };
      case 'put_many':
        putMany(
          store,
          a,
          (b as unknown as [number | string, unknown][]).map(
            ([label, data]) =>
              [
                resolveEid(label, ids),
                resolveRefs(data, ids) as Record<string, unknown>
              ] as const
          )
        );
        return { status: 'ok', value: null };
      case 'remove':
        remove(store, eid(), b);
        return { status: 'ok', value: null };
      case 'delete':
        deleteEntity(store, eid());
        return { status: 'ok', value: null };
      case 'get':
        return { status: 'ok', value: get(store, eid(), b) ?? null };
      case 'exists':
        return { status: 'ok', value: exists(store, eid()) };
      case 'entities':
        return { status: 'ok', value: entities(store) };
      case 'query': {
        const q = resolveRefs(a, ids) as Record<string, unknown>;
        const opts = queryOptions(q, ids);
        if (q.select !== undefined) {
          return {
            status: 'ok',
            value: select(store, q.select as string[], opts)
          };
        }
        return { status: 'ok', value: query(store, opts) };
      }
      case 'discard_changes':
        discardChanges(store);
        return { status: 'ok', value: null };
      case 'changes':
        return { status: 'ok', value: takeChanges(store) };
      case 'begin':
        begin(store);
        return { status: 'ok', value: null };
      case 'commit':
        commit(store);
        return { status: 'ok', value: null };
      case 'rollback':
        rollback(store);
        return { status: 'ok', value: null };
      case 'savepoint':
        savepoint(store, a);
        return { status: 'ok', value: null };
      case 'release':
        release(store, a);
        return { status: 'ok', value: null };
      case 'rollback_to':
        rollbackTo(store, a);
        return { status: 'ok', value: null };
      case 'host_define':
        defineCollection(store, a, b as HostKeyType);
        return { status: 'ok', value: null };
      case 'host_collections':
        return {
          status: 'ok',
          value: Object.fromEntries(hostCollections(store))
        };
      case 'host_put':
        hostPut(store, a, b as unknown as HostKey, resolveRefs(c, ids));
        return { status: 'ok', value: null };
      case 'host_delete':
        hostDelete(store, a, b as unknown as HostKey);
        return { status: 'ok', value: null };
      case 'host_get': {
        const value = hostGet(store, a, b as unknown as HostKey);
        return {
          status: 'ok',
          value: value === undefined ? 'missing' : { value }
        };
      }
      case 'host_scan':
        return {
          status: 'ok',
          value: hostScan(store, a, b as unknown as HostScanOptions)
        };
      case 'host_count':
        return { status: 'ok', value: hostCount(store, a) };
      case 'inspect_lifetime': {
        const target = eid();
        const result = inspectEntity(store, target);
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
        let matchesName = true;
        let uniqueForName = true;
        if (lifetimes.has(b)) {
          matchesName = lifetime === lifetimes.get(b);
        } else {
          uniqueForName = ![...lifetimes.values()].includes(lifetime);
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
        const result = inspectEntity(store, eid());
        if (result.status !== 'ok') {
          return { error: result.status, status: 'error' };
        }
        return { status: 'ok', value: result.value?.components ?? null };
      }
      case 'inspect_definitions': {
        const q = resolveRefs(a, ids) as Record<string, unknown>;
        const result = inspectDefinitions(store, queryOptions(q, ids));
        if (result.status !== 'ok') {
          return { error: result.status, status: 'error' };
        }
        return { status: 'ok', value: result.value.map(d => d.name) };
      }
      case 'inspect_entities': {
        const q = resolveRefs(a, ids) as Record<string, unknown>;
        const result = inspectEntities(store, queryOptions(q, ids));
        if (result.status !== 'ok') {
          return { error: result.status, status: 'error' };
        }
        return { status: 'ok', value: result.value.map(e => e.id) };
      }
      case 'inspect_references': {
        const result = inspectReferences(
          store,
          eid(),
          b as ReferenceDirection,
          c as Page
        );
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
        const result = inspectChanges(store, op[1] as Page);
        if (result.status !== 'ok') {
          return { error: result.status, status: 'error' };
        }
        return {
          status: 'ok',
          value: result.value.map(entry => [
            entry.id,
            entry.component,
            entry.kind,
            entry.data,
            entry.lifetime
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
        const result = startRecording(store, {
          maxBytes: opts.max_bytes,
          maxMatchedIds: opts.max_matched_ids,
          maxRecords: opts.max_records,
          previous: opts.previous,
          systems: opts.systems
        });
        if (result.status !== 'ok') {
          return { error: result.status, status: 'error' };
        }
        context.recordings.set(a, result.value);
        return { status: 'ok', value: null };
      }
      case 'detach':
        context.recordings.get(a)!.detach();
        return { status: 'ok', value: null };
      case 'execution_log': {
        const page = context.recordings
          .get(a)!
          .read({ after: op[2] as number });
        const rows = page.records.map(record => {
          const { sequence, type } = record;
          switch (record.type) {
            case 'system': {
              const matches = record.matches?.map(match => {
                const label = [...ids].find(([, id]) => match.id === id)?.[0];
                return {
                  label: label ?? null,
                  lifetime_ok:
                    label !== undefined &&
                    match.lifetime === lifetimes.get(label)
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
        const page = context.recordings
          .get(a)!
          .read(op[2] as { after?: number; limit?: number });
        return { status: 'ok', value: page };
      }
      case 'inspect_busy': {
        const target = eid();
        return {
          status: 'ok',
          value: [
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
          ]
        };
      }
      case 'inspect_schedules': {
        const named = (names: string[]) =>
          names.map(name => systems!.get(name)!);
        const timeSource = b as 'caller' | 'engine';
        const result = inspectSchedules(
          store,
          named(a as unknown as string[]),
          timeSource,
          c as Page
        );
        if (result.status !== 'ok') {
          return { error: result.status, status: 'error' };
        }
        return {
          status: 'ok',
          value: result.value.map(entry => ({
            every: entry.every,
            name: entry.name,
            next_due: entry.nextDue,
            recorded_at: entry.recordedAt,
            time_source: entry.timeSource
          }))
        };
      }
      case 'arm': {
        const named = (names: string[]) =>
          names.map(name => systems!.get(name)!);
        armSystems(
          store,
          named(a as unknown as string[]),
          b as unknown as number
        );
        return { status: 'ok', value: null };
      }
      case 'due': {
        const named = (names: string[]) =>
          names.map(name => systems!.get(name)!);
        return {
          status: 'ok',
          value: dueSystems(
            store,
            named(a as unknown as string[]),
            b as unknown as number
          ).map(s => s.name)
        };
      }
      case 'next_due': {
        const named = (names: string[]) =>
          names.map(name => systems!.get(name)!);
        return {
          status: 'ok',
          value: nextDue(store, named(a as unknown as string[])) ?? null
        };
      }
      case 'run': {
        const ran = runSystem(
          store,
          systems!.get(a)!,
          b as unknown as number,
          undefined
        ) as (number | [number, unknown])[];
        return { status: 'ok', value: ran };
      }
      default:
        throw new Error(`Unknown op ${kind}`);
    }
  } catch (error) {
    return classifyError(error);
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
  const steps = testCase.ops.map(op => execOp(context, op));
  const committed = snapshotCommitted(store);
  return {
    committed,
    ids: Object.fromEntries(context.ids),
    lifetimes: Object.fromEntries(context.lifetimes),
    steps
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
  const steps = testCase.ops.map(op => execOp(context, op));
  const committed = snapshotCommitted(store);
  return {
    committed,
    ids: Object.fromEntries(context.ids),
    lifetimes: Object.fromEntries(context.lifetimes),
    steps
  };
};
