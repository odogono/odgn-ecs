// Seeded fast-check generator for abstract Store-op cases and renderer
// into corpus-format Store-op cases (docs/plans/conformance.md).
//
// Generating and shrinking abstract setup + steps guarantees that dropping
// any setup item or step during shrinking never leaves a dangling undefined
// entity label.
import fc from 'fast-check';

import type { ComponentSpec } from '../../impl/ts/ecs/src/__test__/support/conformance-runner';
import type { ConformanceCase } from './protocol';

export const GENERATED_OPS = [
  'create',
  'define',
  'put',
  'put_many',
  'remove',
  'delete',
  'query',
  'get',
  'changes',
  'begin',
  'commit',
  'rollback',
  'savepoint',
  'release',
  'rollback_to'
] as const;

export const TARGETED_ERRORS = [
  'argument_error',
  'constraint',
  'incompatible_change',
  'invalid_component',
  'invalid_transaction',
  'invalid_value',
  'missing_value',
  'referenced',
  'reserved_column',
  'unknown_component',
  'unknown_entity',
  'unknown_property'
] as const;

const COMP_NAMES = ['stats', 'link', 'tag'] as const;
const SAVEPOINTS = ['s1', 's2', 'S1'] as const;

type EntityRef =
  { index: number; kind: 'created' } | { id: number; kind: 'missing' };

type DefineVariant =
  | 'bad_name'
  | 'bad_type'
  | 'link_cascade'
  | 'link_nullify'
  | 'link_restrict'
  | 'reserved_col'
  | 'stats_base'
  | 'stats_incompat_type'
  | 'stats_redef_add'
  | 'stats_redef_drop'
  | 'stats_redef_req_default'
  | 'stats_redef_unique'
  | 'stats_req_no_default'
  | 'tag_base'
  | 'tag_with_fields';

type InitDefVariant =
  | 'link_cascade'
  | 'link_nullify'
  | 'link_restrict'
  | 'stats_base'
  | 'stats_redef_unique'
  | 'stats_req_no_default'
  | 'tag_base';

type PutFault =
  | 'dangling_ref'
  | 'invalid_value'
  | 'missing_value'
  | 'none'
  | 'unknown_comp'
  | 'unknown_prop';

type QueryFault = 'bad_in' | 'none' | 'unknown_op' | 'unknown_prop';

type PayloadChoice = {
  boolVal: boolean;
  floatVal: number;
  intVal: number;
  jsonVal: unknown;
  omitOptional: boolean;
  refTarget: EntityRef | null;
  strVal: string;
};

/** A condition on any property, whose value may be of another kind */
type CrossCondition = { colIdx: number; op: string; value: unknown };

export type AbstractOp =
  | { kind: 'begin' }
  | { kind: 'changes' }
  | { kind: 'commit' }
  | { kind: 'create' }
  | { kind: 'define'; variant: DefineVariant }
  | { kind: 'delete'; target: EntityRef }
  | { compIdx: number; kind: 'get'; target: EntityRef }
  | {
      compIdx: number;
      fault: PutFault;
      kind: 'put';
      payload: PayloadChoice;
      target: EntityRef;
    }
  | {
      compIdx: number;
      fault: PutFault;
      kind: 'put_many';
      rows: { payload: PayloadChoice; target: EntityRef }[];
    }
  | {
      compIdx: number;
      eids: EntityRef[] | null;
      fault: QueryFault;
      cross: CrossCondition | null;
      filterMode: 'eq' | 'gt' | 'in' | 'neq' | 'none' | 'null';
      filterVal: number | string;
      kind: 'query';
      limit: number | null;
      orderDesc: boolean | null;
    }
  | { kind: 'release'; spIdx: number; targetOpen: boolean }
  | { compIdx: number; kind: 'remove'; target: EntityRef; unknownComp: boolean }
  | { kind: 'rollback' }
  | { kind: 'rollback_to'; spIdx: number; targetOpen: boolean }
  | { kind: 'savepoint'; spIdx: number };

export type AbstractCase = {
  initDefs: InitDefVariant[];
  initEntityCount: number;
  ops: AbstractOp[];
};

const DEFINE_SPECS: Record<DefineVariant, ComponentSpec> = {
  bad_name: {
    columns: [{ name: 'x', type: 'int' }],
    name: '1bad'
  },
  bad_type: {
    columns: [{ name: 'x', type: 'bogus' as never }],
    name: 'stats'
  },
  link_cascade: {
    columns: [
      { name: 'target', on_delete: 'cascade', type: 'eid' } as never,
      { name: 'meta', type: 'json' }
    ],
    name: 'link'
  },
  link_nullify: {
    columns: [
      { name: 'target', on_delete: 'nullify', type: 'eid' } as never,
      { name: 'meta', type: 'json' }
    ],
    name: 'link'
  },
  link_restrict: {
    columns: [
      { name: 'target', on_delete: 'restrict', type: 'eid' } as never,
      { name: 'meta', type: 'json' }
    ],
    name: 'link'
  },
  reserved_col: {
    columns: [{ name: 'id', type: 'int' }],
    name: 'tag'
  },
  stats_base: {
    columns: [
      { default: 10, name: 'hp', type: 'int' },
      { name: 'code', type: 'string' }
    ],
    name: 'stats'
  },
  stats_incompat_type: {
    columns: [
      { name: 'hp', type: 'string' },
      { name: 'code', type: 'string' }
    ],
    name: 'stats'
  },
  stats_redef_add: {
    columns: [
      { default: 10, name: 'hp', type: 'int' },
      { name: 'code', type: 'string' },
      { default: 3, name: 'mp', type: 'int' }
    ],
    name: 'stats'
  },
  stats_redef_drop: {
    columns: [{ default: 5, name: 'hp', type: 'int' }],
    name: 'stats'
  },
  stats_redef_req_default: {
    columns: [
      { default: 10, name: 'hp', optional: false, type: 'int' },
      { name: 'code', type: 'string' }
    ],
    name: 'stats'
  },
  stats_redef_unique: {
    columns: [
      { default: 10, name: 'hp', type: 'int' },
      {
        case_insensitive: true,
        name: 'code',
        type: 'string',
        unique: true
      } as never
    ],
    name: 'stats'
  },
  stats_req_no_default: {
    columns: [
      { name: 'hp', optional: false, type: 'int' },
      { name: 'code', type: 'string' }
    ],
    name: 'stats'
  },
  tag_base: {
    columns: [],
    name: 'tag'
  },
  tag_with_fields: {
    columns: [
      { default: false, name: 'flag', type: 'boolean' },
      { name: 'score', type: 'float' }
    ],
    name: 'tag'
  }
};

const entityRefArb: fc.Arbitrary<EntityRef> = fc.oneof(
  {
    arbitrary: fc.integer({ max: 5, min: 0 }).map(index => ({
      index,
      kind: 'created' as const
    })),
    weight: 9
  },
  {
    arbitrary: fc.constantFrom(999, 1000).map(id => ({
      id,
      kind: 'missing' as const
    })),
    weight: 1
  }
);

const payloadArb: fc.Arbitrary<PayloadChoice> = fc.record({
  boolVal: fc.boolean(),
  floatVal: fc.constantFrom(-1.5, 0, 2, 2.0, 3.5),
  intVal: fc.constantFrom(-1, 0, 1, 2, 10),
  jsonVal: fc.constantFrom(null, 0, 2, 'ok', [1, 2], { a: 1, b: 'x' }),
  omitOptional: fc.boolean(),
  refTarget: fc.oneof(
    { arbitrary: entityRefArb, weight: 8 },
    { arbitrary: fc.constant(null), weight: 2 }
  ),
  strVal: fc.constantFrom('a', 'A', 'b', '')
});

const defineArb: fc.Arbitrary<AbstractOp> = fc
  .oneof(
    {
      arbitrary: fc.constantFrom<DefineVariant>(
        'stats_base',
        'stats_redef_add',
        'stats_redef_drop',
        'stats_redef_req_default',
        'stats_redef_unique',
        'stats_req_no_default',
        'link_restrict',
        'link_nullify',
        'link_cascade',
        'tag_base',
        'tag_with_fields'
      ),
      weight: 8
    },
    {
      arbitrary: fc.constantFrom<DefineVariant>(
        'bad_name',
        'bad_type',
        'reserved_col',
        'stats_incompat_type'
      ),
      weight: 2
    }
  )
  .map(variant => ({ kind: 'define', variant }));

const putFaultArb: fc.Arbitrary<PutFault> = fc.oneof(
  { arbitrary: fc.constant<PutFault>('none'), weight: 17 },
  {
    arbitrary: fc.constantFrom<PutFault>(
      'unknown_prop',
      'invalid_value',
      'missing_value',
      'dangling_ref',
      'unknown_comp'
    ),
    weight: 3
  }
);

const putArb: fc.Arbitrary<AbstractOp> = fc.record({
  compIdx: fc.integer({ max: COMP_NAMES.length - 1, min: 0 }),
  fault: putFaultArb,
  kind: fc.constant('put' as const),
  payload: payloadArb,
  target: entityRefArb
});

const putManyArb: fc.Arbitrary<AbstractOp> = fc.record({
  compIdx: fc.integer({ max: COMP_NAMES.length - 1, min: 0 }),
  fault: fc.oneof(
    { arbitrary: fc.constant<PutFault>('none'), weight: 8 },
    {
      arbitrary: fc.constantFrom<PutFault>(
        'unknown_prop',
        'invalid_value',
        'dangling_ref',
        'unknown_comp'
      ),
      weight: 2
    }
  ),
  kind: fc.constant('put_many' as const),
  rows: fc.array(fc.record({ payload: payloadArb, target: entityRefArb }), {
    maxLength: 3,
    minLength: 0
  })
});

/** Query values of every kind, near the values payloads store */
const crossValueArb: fc.Arbitrary<unknown> = fc.constantFrom<unknown[]>(
  null,
  true,
  false,
  0,
  1,
  2,
  1.5,
  '1',
  '10',
  'a',
  'true',
  [1, 2],
  { b: 'x', a: 1 }
);

const crossArb: fc.Arbitrary<CrossCondition | null> = fc.option(
  fc
    .record({
      colIdx: fc.nat({ max: 2 }),
      op: fc.constantFrom('==', '!=', '<', '<=', '>', '>=', 'in'),
      value: crossValueArb,
      values: fc.array(crossValueArb, { maxLength: 3 })
    })
    .map(({ colIdx, op, value, values }) => ({
      colIdx,
      op,
      value: op === 'in' ? values : value
    })),
  { freq: 1 }
);

const queryArb: fc.Arbitrary<AbstractOp> = fc.record({
  compIdx: fc.integer({ max: COMP_NAMES.length - 1, min: 0 }),
  eids: fc.oneof(
    { arbitrary: fc.constant(null), weight: 7 },
    {
      arbitrary: fc.array(entityRefArb, { maxLength: 3, minLength: 1 }),
      weight: 3
    }
  ),
  fault: fc.oneof(
    { arbitrary: fc.constant<QueryFault>('none'), weight: 17 },
    {
      arbitrary: fc.constantFrom<QueryFault>(
        'unknown_prop',
        'unknown_op',
        'bad_in'
      ),
      weight: 3
    }
  ),
  cross: crossArb,
  filterMode: fc.constantFrom<'eq' | 'gt' | 'in' | 'neq' | 'none' | 'null'>(
    'none',
    'eq',
    'neq',
    'gt',
    'in',
    'null'
  ),
  filterVal: fc.constantFrom<number | string>(0, 2, 10, 'a', 'A'),
  kind: fc.constant('query' as const),
  limit: fc.oneof(
    { arbitrary: fc.constant(null), weight: 7 },
    { arbitrary: fc.integer({ max: 4, min: 0 }), weight: 3 }
  ),
  orderDesc: fc.oneof(
    { arbitrary: fc.constant(null), weight: 5 },
    { arbitrary: fc.boolean(), weight: 5 }
  )
});

const removeArb: fc.Arbitrary<AbstractOp> = fc.record({
  compIdx: fc.integer({ max: COMP_NAMES.length - 1, min: 0 }),
  kind: fc.constant('remove' as const),
  target: entityRefArb,
  unknownComp: fc.oneof(
    { arbitrary: fc.constant(false), weight: 9 },
    { arbitrary: fc.constant(true), weight: 1 }
  )
});

const spIdxArb = fc.integer({ max: SAVEPOINTS.length - 1, min: 0 });

const abstractOpArb: fc.Arbitrary<AbstractOp> = fc.oneof(
  { arbitrary: fc.constant({ kind: 'create' as const }), weight: 8 },
  { arbitrary: defineArb, weight: 8 },
  { arbitrary: putArb, weight: 22 },
  { arbitrary: putManyArb, weight: 6 },
  { arbitrary: removeArb, weight: 7 },
  {
    arbitrary: entityRefArb.map(target => ({
      kind: 'delete' as const,
      target
    })),
    weight: 9
  },
  { arbitrary: queryArb, weight: 10 },
  {
    arbitrary: fc.record({
      compIdx: fc.integer({ max: COMP_NAMES.length - 1, min: 0 }),
      kind: fc.constant('get' as const),
      target: entityRefArb
    }),
    weight: 6
  },
  { arbitrary: fc.constant({ kind: 'changes' as const }), weight: 5 },
  { arbitrary: fc.constant({ kind: 'begin' as const }), weight: 4 },
  { arbitrary: fc.constant({ kind: 'commit' as const }), weight: 4 },
  { arbitrary: fc.constant({ kind: 'rollback' as const }), weight: 4 },
  {
    arbitrary: spIdxArb.map(spIdx => ({ kind: 'savepoint' as const, spIdx })),
    weight: 7
  },
  {
    arbitrary: fc.record({
      kind: fc.constant('release' as const),
      spIdx: spIdxArb,
      targetOpen: fc.oneof(
        { arbitrary: fc.constant(true), weight: 7 },
        { arbitrary: fc.constant(false), weight: 3 }
      )
    }),
    weight: 5
  },
  {
    arbitrary: fc.record({
      kind: fc.constant('rollback_to' as const),
      spIdx: spIdxArb,
      targetOpen: fc.oneof(
        { arbitrary: fc.constant(true), weight: 7 },
        { arbitrary: fc.constant(false), weight: 3 }
      )
    }),
    weight: 6
  }
);

const initDefsArb: fc.Arbitrary<InitDefVariant[]> = fc
  .tuple(
    fc.option(
      fc.constantFrom<InitDefVariant>(
        'stats_base',
        'stats_redef_unique',
        'stats_req_no_default'
      ),
      { freq: 4, nil: null }
    ),
    fc.option(
      fc.constantFrom<InitDefVariant>(
        'link_restrict',
        'link_nullify',
        'link_cascade'
      ),
      { freq: 4, nil: null }
    ),
    fc.option(fc.constant<InitDefVariant>('tag_base'), { freq: 3, nil: null })
  )
  .map(items => items.filter((v): v is InitDefVariant => v !== null));

export const abstractCaseArb = (maxLength = 30): fc.Arbitrary<AbstractCase> =>
  fc.record({
    initDefs: initDefsArb,
    initEntityCount: fc.oneof(
      { arbitrary: fc.constant(0), weight: 1 },
      { arbitrary: fc.integer({ max: 3, min: 2 }), weight: 4 }
    ),
    ops: fc.array(abstractOpArb, { maxLength, minLength: 1, size: '+1' })
  });

const resolveEntity = (ref: EntityRef, created: string[]): number | string => {
  if (ref.kind === 'missing' || created.length === 0) {
    return ref.kind === 'missing' ? ref.id : 999;
  }
  return created[ref.index % created.length]!;
};

const renderPayload = (
  compName: string,
  schema: ComponentSpec | undefined,
  payload: PayloadChoice,
  fault: PutFault,
  created: string[]
): Record<string, unknown> => {
  const data: Record<string, unknown> = {};
  const cols = schema?.columns ?? [];

  for (const col of cols) {
    const colRec = col as unknown as Record<string, unknown>;
    const name = colRec.name as string;
    const type = colRec.type as string;
    const optional = colRec.optional !== false;
    const hasDefault = colRec.default !== undefined;

    if (fault === 'missing_value' && !optional) {
      data[name] = null;
      continue;
    }

    if (type !== 'eid' && payload.omitOptional && (optional || hasDefault)) {
      continue;
    }

    switch (type) {
      case 'int':
        data[name] = payload.intVal;
        break;
      case 'float':
        data[name] = payload.floatVal;
        break;
      case 'string':
        data[name] = payload.strVal;
        break;
      case 'boolean':
        data[name] = payload.boolVal;
        break;
      case 'eid':
        if (fault === 'dangling_ref') {
          data[name] = 999;
        } else if (payload.refTarget === null) {
          data[name] = null;
        } else {
          const resolved = resolveEntity(payload.refTarget, created);
          data[name] =
            typeof resolved === 'string' ? { $ref: resolved } : resolved;
        }
        break;
      case 'json':
        data[name] = payload.jsonVal;
        break;
      default:
        data[name] = payload.strVal;
    }
  }

  if (fault === 'unknown_prop') {
    data.no_such_prop = 1;
  } else if (fault === 'invalid_value') {
    if (cols.length > 0) {
      const first = cols[0] as unknown as Record<string, unknown>;
      const name = first.name as string;
      const type = first.type as string;
      data[name] =
        type === 'int'
          ? 9_007_199_254_740_992
          : type === 'string'
            ? 123
            : type === 'eid'
              ? 'not_an_eid'
              : type === 'boolean'
                ? 'not_a_bool'
                : 'bad';
    } else if (compName === 'stats') {
      data.hp = 'bad';
    }
  } else if (fault === 'dangling_ref' && compName === 'link') {
    data.target = 999;
  }

  return data;
};

/**
 * Renders an abstract case into a self-contained corpus Store-op case.
 * Every entity label referenced by any op is guaranteed to have been created
 * earlier in the rendered case (non-existent entities use numeric IDs).
 */
export const renderCase = (abstractCase: AbstractCase): ConformanceCase => {
  const components: ComponentSpec[] = [];
  const schemas = new Map<string, ComponentSpec>();
  for (const variant of abstractCase.initDefs) {
    const spec = DEFINE_SPECS[variant];
    if (!schemas.has(spec.name)) {
      components.push(spec);
      schemas.set(spec.name, spec);
    }
  }

  const created: string[] = [];
  const entities: { id: string }[] = [];
  for (let i = 0; i < abstractCase.initEntityCount; i++) {
    const label = `e${created.length}`;
    created.push(label);
    entities.push({ id: label });
  }

  const ops: unknown[][] = [];
  const openSavepoints: string[] = [];

  for (const step of abstractCase.ops) {
    switch (step.kind) {
      case 'create': {
        const label = `e${created.length}`;
        created.push(label);
        ops.push(['create', label]);
        break;
      }
      case 'define': {
        const spec = DEFINE_SPECS[step.variant];
        ops.push(['define', spec]);
        if (
          step.variant !== 'bad_name' &&
          step.variant !== 'bad_type' &&
          step.variant !== 'reserved_col' &&
          step.variant !== 'stats_incompat_type'
        ) {
          schemas.set(spec.name, spec);
        }
        break;
      }
      case 'put': {
        const compName =
          step.fault === 'unknown_comp'
            ? 'no_such_comp'
            : COMP_NAMES[step.compIdx]!;
        const target = resolveEntity(step.target, created);
        const data = renderPayload(
          compName,
          schemas.get(compName),
          step.payload,
          step.fault,
          created
        );
        ops.push(['put', target, compName, data]);
        break;
      }
      case 'put_many': {
        const compName =
          step.fault === 'unknown_comp'
            ? 'no_such_comp'
            : COMP_NAMES[step.compIdx]!;
        const schema = schemas.get(compName);
        const rows = step.rows.map((row, idx) => [
          resolveEntity(row.target, created),
          renderPayload(
            compName,
            schema,
            row.payload,
            idx === 0 ? step.fault : 'none',
            created
          )
        ]);
        ops.push(['put_many', compName, rows]);
        break;
      }
      case 'remove': {
        const compName = step.unknownComp
          ? 'no_such_comp'
          : COMP_NAMES[step.compIdx]!;
        ops.push(['remove', resolveEntity(step.target, created), compName]);
        break;
      }
      case 'delete':
        ops.push(['delete', resolveEntity(step.target, created)]);
        break;
      case 'get':
        ops.push([
          'get',
          resolveEntity(step.target, created),
          COMP_NAMES[step.compIdx]!
        ]);
        break;
      case 'query': {
        const compName = COMP_NAMES[step.compIdx]!;
        const schema = schemas.get(compName);
        const q: Record<string, unknown> = { with: [compName] };

        if (step.fault === 'unknown_prop') {
          q.where = [[compName, 'no_such_prop', 1]];
        } else if (step.fault === 'unknown_op') {
          const col =
            (schema?.columns[0] as unknown as { name?: string } | undefined)
              ?.name ?? 'hp';
          q.where = [[compName, col, 'bogus_op', 1]];
        } else if (step.fault === 'bad_in') {
          const col =
            (schema?.columns[0] as unknown as { name?: string } | undefined)
              ?.name ?? 'hp';
          q.where = [[compName, col, 'in', 1]];
        } else if (schema && schema.columns.length > 0) {
          const { cross } = step;
          const first = schema.columns[0] as unknown as {
            name: string;
            type: string;
          };
          if (cross) {
            const col = schema.columns[
              cross.colIdx % schema.columns.length
            ] as unknown as { name: string };
            q.where = [[compName, col.name, cross.op, cross.value]];
          } else if (step.filterMode === 'null') {
            q.where = [[compName, first.name, null]];
          } else if (step.filterMode === 'eq') {
            const v =
              first.type === 'int'
                ? typeof step.filterVal === 'number'
                  ? step.filterVal
                  : 10
                : first.type === 'string'
                  ? typeof step.filterVal === 'string'
                    ? step.filterVal
                    : 'a'
                  : first.type === 'boolean'
                    ? true
                    : first.type === 'eid'
                      ? created.length > 0
                        ? { $ref: created[0]! }
                        : 999
                      : 0;
            q.where = [[compName, first.name, v]];
          } else if (step.filterMode === 'neq') {
            q.where = [[compName, first.name, '!=', null]];
          } else if (step.filterMode === 'gt' && first.type === 'int') {
            q.where = [[compName, first.name, '>', 0]];
          } else if (step.filterMode === 'in') {
            const list =
              first.type === 'int'
                ? [0, 2, 10]
                : first.type === 'string'
                  ? ['a', 'b']
                  : first.type === 'eid'
                    ? created.length > 0
                      ? [{ $ref: created[0]! }, 999]
                      : [999]
                    : [true];
            q.where = [[compName, first.name, 'in', list]];
          }
          if (step.orderDesc !== null) {
            q.order_by = step.orderDesc
              ? [[compName, first.name, 'desc']]
              : [[compName, first.name]];
          }
        }

        if (step.eids !== null) {
          q.eids = step.eids.map(ref => resolveEntity(ref, created));
        }
        if (step.limit !== null) {
          q.limit = step.limit;
        }
        ops.push(['query', q]);
        break;
      }
      case 'changes':
        ops.push(['changes']);
        break;
      case 'begin':
        ops.push(['begin']);
        break;
      case 'commit':
        ops.push(['commit']);
        openSavepoints.length = 0;
        break;
      case 'rollback':
        ops.push(['rollback']);
        openSavepoints.length = 0;
        break;
      case 'savepoint': {
        const name = SAVEPOINTS[step.spIdx]!;
        ops.push(['savepoint', name]);
        openSavepoints.push(name);
        break;
      }
      case 'release': {
        const name =
          step.targetOpen && openSavepoints.length > 0
            ? openSavepoints[
                openSavepoints.length - 1 - (step.spIdx % openSavepoints.length)
              ]!
            : SAVEPOINTS[step.spIdx]!;
        ops.push(['release', name]);
        const idx = openSavepoints.lastIndexOf(name);
        if (idx >= 0) {
          openSavepoints.length = idx;
        }
        break;
      }
      case 'rollback_to': {
        const name =
          step.targetOpen && openSavepoints.length > 0
            ? openSavepoints[
                openSavepoints.length - 1 - (step.spIdx % openSavepoints.length)
              ]!
            : SAVEPOINTS[step.spIdx]!;
        ops.push(['rollback_to', name]);
        const idx = openSavepoints.lastIndexOf(name);
        if (idx >= 0) {
          openSavepoints.length = idx;
        }
        break;
      }
    }
  }

  return { components, entities, ops };
};
