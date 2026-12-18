// Runs the shared, language-neutral cases in corpus/ (corpus/README.md), as
// impl/elixir/odgn_ecs/test/conformance_test.exs does, once per backend.

import { describe, expect, onTestFinished, test } from 'bun:test';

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
  advanceEntityIdFloor,
  armSystems,
  begin,
  closeStore,
  commit,
  component,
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
  type ColumnInput,
  type Condition,
  type HostKey,
  type HostKeyType,
  type HostScanOptions,
  type OnDelete,
  type Order,
  type QueryOptions,
  type System
} from '../../store';
import type { CorpusBackend } from './backends';
import { suite } from './corpus';

type ComponentSpec = { columns: ColumnInput[]; name: string };

type Spec = {
  cases: {
    expect: unknown[];
    name: string;
    query: Record<string, unknown>;
    select?: string[];
  }[];
  components: ComponentSpec[];
  entities: { components?: Record<string, unknown>; id: string }[];
};

type Ids = Map<string, number>;

/** `{"$ref": label}` anywhere becomes that entity's id */
const resolve = (v: unknown, ids: Ids): unknown => {
  if (Array.isArray(v)) {
    return v.map(x => resolve(x, ids));
  }
  if (v && typeof v === 'object') {
    const o = v as Record<string, unknown>;
    if (typeof o.$ref === 'string') {
      const id = ids.get(o.$ref);
      if (id === undefined) {
        throw new Error(`Unknown label ${o.$ref}`);
      }
      return id;
    }
    return Object.fromEntries(
      Object.entries(o).map(([k, x]) => [k, resolve(x, ids)])
    );
  }
  return v;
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

const definition = (c: ComponentSpec) =>
  component(
    c.name,
    c.columns.map(col => columnOf(col as Record<string, unknown>))
  );

const build = async (backend: CorpusBackend, spec: Omit<Spec, 'cases'>) => {
  const store = await backend.open();
  onTestFinished(() => closeStore(store));
  for (const c of spec.components) {
    define(store, definition(c));
  }
  const ids: Ids = new Map();
  for (const e of spec.entities) {
    ids.set(e.id, createEntity(store));
  }
  for (const e of spec.entities) {
    for (const [name, data] of Object.entries(e.components ?? {})) {
      put(
        store,
        ids.get(e.id)!,
        name,
        resolve(data, ids) as Record<string, unknown>
      );
    }
  }
  return {
    ids,
    lifetimes: new Map<string, string>(),
    recordings: new Map<string, Recording<RecordingEntry>>(),
    store
  };
};

const options = (q: Record<string, unknown>, ids: Ids): QueryOptions => ({
  ...(q.with ? { with: q.with as string[] } : {}),
  ...(q.where ? { where: q.where as Condition[] } : {}),
  ...(q.eids
    ? { eids: (q.eids as string[]).map(label => ids.get(label) ?? -1) }
    : {}),
  ...(q.order_by ? { orderBy: q.order_by as Order[] } : {}),
  ...(q.limit !== undefined ? { limit: q.limit as number } : {})
});

type OpSpec = Omit<Spec, 'cases'> & {
  cases: {
    expect?: [string, string, string, unknown][];
    name: string;
    ops: unknown[][];
  }[];
};

/** Runs one store op (corpus/README.md, "Store-op cases") */
const runOp = (context: Awaited<ReturnType<typeof build>>, op: unknown[]) => {
  const { ids, lifetimes, store } = context;
  const [kind, a, b, c] = op as [string, string, string, unknown];
  const eid = () => ids.get(a)!;
  switch (kind) {
    case 'import':
      ensureEntity(store, op[2] as number);
      ids.set(a, op[2] as number);
      break;
    case 'advance_entity_id_floor':
      advanceEntityIdFloor(store, op[1] as number);
      break;
    case 'eid':
      expect(eid()).toBe(op[2] as number);
      break;
    case 'create':
      ids.set(a, createEntity(store));
      break;
    case 'define':
      define(store, definition(a as unknown as ComponentSpec));
      break;
    case 'put':
      put(store, eid(), b, resolve(c, ids) as Record<string, unknown>);
      break;
    case 'put_many':
      putMany(
        store,
        a,
        (b as unknown as [string, unknown][]).map(
          ([label, data]) =>
            [
              ids.get(label)!,
              resolve(data, ids) as Record<string, unknown>
            ] as const
        )
      );
      break;
    case 'fails': {
      // `["fails", kind, op]`: the op throws a StoreError of that kind
      let thrown: unknown;
      try {
        runOp(context, b as unknown as unknown[]);
      } catch (error) {
        thrown = error;
      }
      expect((thrown as { code?: string } | undefined)?.code).toBe(a);
      break;
    }
    case 'remove':
      remove(store, eid(), b);
      break;
    case 'delete':
      deleteEntity(store, eid());
      break;
    case 'inspect_lifetime': {
      const result = inspectEntity(store, eid());
      if (result.status !== 'ok' || !result.value) {
        throw new Error('Expected a live Entity');
      }
      const { id, lifetime } = result.value;
      expect(id).toBe(eid());
      expect(inspectEntities(store, { eids: [eid()] })).toEqual({
        status: 'ok',
        value: [{ id, lifetime }]
      });
      if (lifetimes.has(b)) {
        expect(lifetime).toBe(lifetimes.get(b)!);
      } else {
        expect([...lifetimes.values()]).not.toContain(lifetime);
        lifetimes.set(b, lifetime);
      }
      break;
    }
    case 'inspect_entity': {
      const result = inspectEntity(store, eid());
      expect(result.status).toBe('ok');
      if (result.status === 'ok') {
        expect(result.value?.components ?? null).toEqual(
          resolve(b, ids) as never
        );
      }
      break;
    }
    case 'inspect_entities':
    case 'inspect_definitions': {
      const q = resolve(a, ids) as Record<string, unknown>;
      const opts = {
        ...options(q, ids),
        offset: q.offset as number | undefined
      };
      const expected = b as unknown as string[];
      if (kind === 'inspect_definitions') {
        const result = inspectDefinitions(store, opts);
        expect(result.status === 'ok' && result.value.map(d => d.name)).toEqual(
          expected
        );
      } else {
        const result = inspectEntities(store, opts);
        expect(result.status === 'ok' && result.value.map(e => e.id)).toEqual(
          expected.map(label => ids.get(label)!)
        );
      }
      break;
    }
    case 'inspect_references': {
      const result = inspectReferences(
        store,
        eid(),
        b as ReferenceDirection,
        c as Page
      );
      if (result.status !== 'ok') {
        throw new Error('Expected Reference inspection to be available');
      }
      const expected = op[4] as [string, string, string, OnDelete, string][];
      const endpoint = (label: string) => {
        const id = ids.get(label)!;
        const entity = inspectEntity(store, id);
        if (entity.status !== 'ok' || !entity.value) {
          throw new Error('Expected a live Reference endpoint');
        }
        return { id, lifetime: entity.value.lifetime };
      };
      expect(result.value).toEqual(
        expected.map(([holder, component, property, onDelete, target]) => ({
          component,
          componentPending: false,
          holder: endpoint(holder),
          onDelete,
          property,
          target: endpoint(target),
          targetPendingDeletion: false
        }))
      );
      break;
    }
    case 'inspect_changes': {
      const result = inspectChanges(store, op[1] as Page);
      if (result.status !== 'ok') {
        throw new Error('Expected Change set inspection to be available');
      }
      const expected = op[2] as [string, string, string, unknown, string][];
      expect(result.value).toEqual(
        expected.map(([label, component, kind, data, lifetime]) => ({
          component,
          data: resolve(data, ids),
          id: ids.get(label),
          kind,
          lifetime: lifetimes.get(lifetime)
        })) as never
      );
      break;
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
        throw new Error('Unexpected busy recorder');
      }
      context.recordings.set(a, result.value);
      break;
    }
    case 'detach':
      context.recordings.get(a)!.detach();
      break;
    case 'execution_log': {
      const page = context.recordings.get(a)!.read({ after: op[2] as number });
      expect(page.status).toBe('active');
      const rows = page.records.map(record => {
        const { sequence, type } = record;
        switch (record.type) {
          case 'system': {
            expect(record.timeSource).toBe('caller');
            expect(record.context).toBeNull();
            const matches = record.matches?.map(match => {
              const label = [...ids].find(([, id]) => match.id === id)![0];
              expect(match.lifetime).toBe(lifetimes.get(label)!);
              return label;
            });
            return [
              sequence,
              type,
              record.name ?? null,
              record.at,
              record.transactional,
              record.matched,
              matches ?? null,
              record.omitted
            ];
          }
          case 'outcome':
            expect(
              Number.isFinite(record.durationMs) && record.durationMs >= 0
            ).toBe(true);
            return [sequence, type, record.execution, record.outcome];
          case 'transaction':
            return [
              sequence,
              type,
              record.execution,
              record.outcome,
              record.commit
            ];
          case 'change':
            return [sequence, type, record.component, record.commit];
        }
      });
      expect(rows).toEqual(op[3] as never);
      break;
    }
    case 'recording': {
      const page = context.recordings
        .get(a)!
        .read(op[2] as { after?: number; limit?: number });
      const expected = op[3] as {
        bytes: number;
        evicted: number;
        latest: number;
        records: Record<string, unknown>[];
        status: string;
      };
      const records = expected.records.map(
        ({ id, lifetime, previous, ...rest }) => ({
          ...(resolve(rest, ids) as Record<string, unknown>),
          id: ids.get(id as string),
          lifetime: lifetimes.get(lifetime as string),
          type: 'change',
          ...(!previous
            ? previous === null
              ? { previous: null }
              : {}
            : {
                previous: {
                  ...(resolve(previous, ids) as Record<string, unknown>),
                  lifetime: lifetimes.get(
                    (previous as { lifetime: string }).lifetime
                  )
                }
              })
        })
      );
      expect(page).toEqual({
        ...expected,
        error: null,
        records
      } as never);
      break;
    }
    case 'inspect_busy':
      expect(startRecording(store, { maxRecords: 0 }).status).toBe('busy');
      expect(inspectChanges(store, { offset: -1 }).status).toBe('busy');
      expect(inspectClocks(store).status).toBe('busy');
      expect(inspectSchedules(store, [], 'caller', { limit: -1 }).status).toBe(
        'busy'
      );
      expect(inspectReferences(store, eid(), 'incoming').status).toBe('busy');
      expect(
        inspectReferences(store, eid(), 'outgoing', { limit: -1 }).status
      ).toBe('busy');
      expect(inspectEntity(store, eid()).status).toBe('busy');
      expect(inspectEntities(store).status).toBe('busy');
      expect(inspectDefinitions(store).status).toBe('busy');
      expect(inspectDefinitions(store, { limit: -1 }).status).toBe('busy');
      expect(inspectEntities(store, { offset: -1 }).status).toBe('busy');
      break;
    case 'get':
      expect(get(store, eid(), b) ?? null).toEqual(resolve(c, ids) as never);
      break;
    case 'exists':
      expect(exists(store, eid())).toBe(b as unknown as boolean);
      break;
    case 'discard_changes':
      discardChanges(store);
      break;
    case 'changes': {
      // `["changes", expect]`: takes the change set now, which starts the next
      const expected = (
        a as unknown as [string, string, string, unknown][]
      ).map(([label, comp, k, data]) => [
        ids.get(label),
        comp,
        k,
        resolve(data, ids)
      ]);
      expect(takeChanges(store)).toEqual(expected as never);
      break;
    }
    case 'entities':
      expect(entities(store)).toEqual(
        (a as unknown as string[]).map(label => ids.get(label)!)
      );
      break;
    case 'begin':
      begin(store);
      break;
    case 'commit':
      commit(store);
      break;
    case 'rollback':
      rollback(store);
      break;
    case 'savepoint':
      savepoint(store, a);
      break;
    case 'release':
      release(store, a);
      break;
    case 'rollback_to':
      rollbackTo(store, a);
      break;
    case 'host_define':
      defineCollection(store, a, b as HostKeyType);
      break;
    case 'host_collections':
      expect(Object.fromEntries(hostCollections(store))).toEqual(
        a as unknown as Record<string, HostKeyType>
      );
      break;
    case 'host_put':
      hostPut(store, a, b as unknown as HostKey, resolve(c, ids));
      break;
    case 'host_delete':
      hostDelete(store, a, b as unknown as HostKey);
      break;
    case 'host_get': {
      const value = hostGet(store, a, b as unknown as HostKey);
      if (op.length >= 4) {
        if (c === 'missing') {
          expect(value).toBeUndefined();
        } else {
          expect(value).toEqual(
            resolve((c as { value: unknown }).value, ids) as never
          );
        }
      }
      break;
    }
    case 'host_scan': {
      const rows = hostScan(store, a, b as unknown as HostScanOptions);
      if (op.length >= 4) {
        expect(rows).toEqual(resolve(c, ids) as never);
      }
      break;
    }
    case 'host_count': {
      const count = hostCount(store, a);
      if (op.length >= 3) {
        expect(count).toBe(b as unknown as number);
      }
      break;
    }
    default:
      throw new Error(`Unknown op ${kind}`);
  }
};

type SystemSpec = Omit<Spec, 'cases'> & {
  cases: { name: string; ops: unknown[][] }[];
  systems: {
    every: number;
    name: string;
    query: Record<string, unknown>;
    select?: string[];
  }[];
};

/** The suites whose cases are store ops, checked against a change set */
const OP_SUITES = [
  'changes',
  'references',
  'definitions',
  'values',
  'host',
  'inspection'
];

export const storeCases = (backend: CorpusBackend) => {
  describe(backend.name, () => {
    for (const [file, spec] of suite<Spec>('query')) {
      describe(`query/${file}`, () => {
        for (const c of spec.cases) {
          test(c.name, async () => {
            const { ids, store } = await build(backend, spec);
            const opts = options(resolve(c.query, ids) as never, ids);
            if (c.select) {
              const actual = select(store, c.select, opts);
              const expected = (c.expect as [string, unknown][]).map(
                ([label, data]) => [ids.get(label), resolve(data, ids)]
              );
              expect(actual).toEqual(expected as never);
            } else {
              expect(query(store, opts)).toEqual(
                (c.expect as string[]).map(label => ids.get(label)!)
              );
            }
          });
        }
      });
    }

    for (const name of OP_SUITES) {
      for (const [file, spec] of suite<OpSpec>(name)) {
        describe(`${name}/${file}`, () => {
          for (const c of spec.cases) {
            // Builds the World, takes its change set, runs the case's ops,
            // and takes the change set again
            test(c.name, async () => {
              const context = await build(backend, spec);
              const { ids, store } = context;
              takeChanges(store);
              for (const op of c.ops) {
                runOp(context, op);
              }
              if (c.expect) {
                const expected = c.expect.map(([label, comp, kind, data]) => [
                  ids.get(label),
                  comp,
                  kind,
                  resolve(data, ids)
                ]);
                expect(takeChanges(store)).toEqual(expected as never);
              }
            });
          }
        });
      }
    }

    for (const [file, spec] of suite<SystemSpec>('systems')) {
      describe(`systems/${file}`, () => {
        for (const c of spec.cases) {
          test(c.name, async () => {
            const context = await build(backend, spec);
            const { ids, store } = context;
            const systems = new Map<string, System<undefined, unknown>>(
              spec.systems.map(s => [
                s.name,
                {
                  every: s.every,
                  name: s.name,
                  query: options(resolve(s.query, ids) as never, ids),
                  run: entities => entities,
                  ...(s.select ? { select: s.select } : {})
                }
              ])
            );
            const named = (names: string[]) => names.map(n => systems.get(n)!);
            // Ops may create entities, so labels are looked up when used
            const labelOf = (eid: number) =>
              [...ids].find(([, id]) => id === eid)?.[0];
            for (const op of c.ops) {
              const [kind, a, b, d] = op as [string, unknown, unknown, unknown];
              switch (kind) {
                case 'inspect_schedules': {
                  const timeSource = b as 'caller' | 'engine';
                  const result = inspectSchedules(
                    store,
                    named(a as string[]),
                    timeSource,
                    d as Page
                  );
                  const expected = op[4] as [
                    string,
                    number | null,
                    number | null
                  ][];
                  expect(result).toEqual({
                    status: 'ok',
                    value: expected.map(([name, recordedAt, nextDue]) => ({
                      every: systems.get(name)!.every,
                      name,
                      nextDue,
                      recordedAt,
                      timeSource
                    }))
                  });
                  break;
                }
                case 'arm':
                  armSystems(store, named(a as string[]), b as number);
                  break;
                case 'due':
                  expect(
                    dueSystems(store, named(a as string[]), b as number).map(
                      s => s.name
                    )
                  ).toEqual(d as string[]);
                  break;
                case 'next_due':
                  expect(nextDue(store, named(a as string[])) ?? null).toEqual(
                    b as number | null
                  );
                  break;
                case 'run': {
                  const ran = runSystem(
                    store,
                    systems.get(a as string)!,
                    b as number,
                    undefined
                  ) as (number | [number, unknown])[];
                  expect(
                    ran.map(e =>
                      Array.isArray(e) ? [labelOf(e[0]), e[1]] : labelOf(e)
                    )
                  ).toEqual(resolve(d, ids) as never);
                  break;
                }
                default:
                  runOp(context, op);
              }
            }
          });
        }
      });
    }
  });
};
