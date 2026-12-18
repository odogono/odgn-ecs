import type { ComponentData } from '../edl/compile';
import type { ComposedEntity, EDLComposition } from '../edl/compose';
import { isReference } from '../edl/grammar-types';
import { cdefFromEDL } from '../edl/helpers';
import { walk } from '../edl/references';
import {
  StoreError,
  normalise,
  validate,
  type Column,
  type Component,
  type Store
} from '../store';
import { cdefToComponent } from '../store/cdef';
import { COLUMN_TYPES } from '../store/component';
import { equal, issue, type ReloadDiagnostic } from './reconcile';

export const schemas = (
  store: Store,
  composition: EDLComposition,
  errors: ReloadDiagnostic[]
) => {
  const defs = new Map(store.components);
  const seen = new Set<string>();
  for (const def of composition.definitions) {
    const { id } = def;
    const old = defs.get(id);
    const next = cdefToComponent(
      cdefFromEDL(def),
      old?.playState,
      old?.buildable
    );
    try {
      if (seen.has(id) || id === 'edl_definition') {
        throw new StoreError(
          'invalid_definition',
          'Repeated or reserved Component Definition.'
        );
      }
      seen.add(id);
      validate(next);
      for (const col of def.columns) {
        if (!COLUMN_TYPES.some(t => t === col.type)) {
          throw new StoreError(
            'invalid_definition',
            `Unknown column type '${col.type}'.`
          );
        }
      }
      for (const col of next.columns) {
        if (col.default != null) {
          // Check the type of time sentinels as strings without resolving the clock.
          normalise({ ...next, columns: [col] }, { [col.name]: col.default });
          if (!safe(col.default)) {
            throw new StoreError(
              'invalid_definition',
              'Number outside the shared range.'
            );
          }
        }
      }
      if (old && !equal(old, next)) {
        errors.push(
          issue(
            'restart_required',
            'schema_changed',
            'Existing Component Definition changed.',
            undefined,
            [id]
          )
        );
      }
      defs.set(id, next);
    } catch (error) {
      if (!(error instanceof StoreError)) {
        throw error;
      }
      errors.push(
        issue('invalid', 'invalid_definition', error.message, undefined, [id])
      );
    }
  }
  return defs;
};

const dynamic = new Set(['current_timestamp', 'current_time', 'current_date']);
const safe = (value: unknown): boolean => {
  if (typeof value === 'number') {
    return (
      Number.isFinite(value) &&
      (!Number.isInteger(value) || Number.isSafeInteger(value))
    );
  }
  return (
    !value ||
    typeof value !== 'object' ||
    isReference(value) ||
    Object.values(value).every(safe)
  );
};

type Context = {
  defs: Map<string, Component>;
  ids: Map<string, number>;
  live: Set<number>;
  missing: Set<string>;
};

export const materialise = (
  entity: ComposedEntity,
  previous: ComposedEntity | undefined,
  baseline: ComponentData,
  { defs, ids, live, missing }: Context,
  errors: ReloadDiagnostic[]
) => {
  const data: ComponentData = Object.create(null);
  for (const [name, fields] of Object.entries(entity.components)) {
    const def = defs.get(name);
    if (!def || name === 'edl_definition') {
      errors.push(
        issue(
          'invalid',
          'unknown_component',
          'Unknown or reserved Component.',
          entity,
          [name]
        )
      );
      continue;
    }
    for (const field of Object.keys(fields)) {
      if (!def.columns.some(col => col.name === field)) {
        errors.push(
          issue(
            'invalid',
            'unknown_property',
            'Unknown Component property.',
            entity,
            [name, field]
          )
        );
      }
    }
    const row: Record<string, unknown> = Object.create(null);
    data[name] = row;
    for (const col of def.columns) {
      const key = col.name,
        path = [name, key];
      const present = Object.hasOwn(fields, key);
      const prior = previous?.components[name];
      const reuse =
        !present &&
        prior &&
        !Object.hasOwn(prior, key) &&
        typeof col.default === 'string' &&
        dynamic.has(col.default);
      if (reuse && !Object.hasOwn(baseline[name] ?? {}, key)) {
        // A missing block already has a diagnostic. Never invent a new time.
        if (baseline[name]) {
          errors.push(
            issue(
              'restart_required',
              'missing_baseline',
              'Missing saved dynamic default.',
              entity,
              path
            )
          );
        }
        continue;
      }
      const value = reuse
        ? baseline[name]![key]
        : present
          ? walk(fields[key], (ref, suffix) => {
              const target = ref.path.slice(1);
              if (missing.has(target)) {
                errors.push(
                  issue(
                    'conflict',
                    'unknown_reference',
                    'Target deleted in play.',
                    entity,
                    [...path, ...suffix]
                  )
                );
              }
              return ids.get(target) ?? ref;
            })
          : undefined;
      try {
        // Unknown IDs stay symbolic. Only a numeric destination can receive one.
        const symbolic =
          isReference(value) && ['int', 'eid', 'float'].includes(col.type);
        const checked = symbolic
          ? value
          : normalise({ ...def, columns: [col] }, { [key]: value })[0];
        if (!safe(checked)) {
          throw new StoreError(
            'invalid_value',
            'Number outside the shared range.'
          );
        }
        if (
          col.type === 'eid' &&
          typeof checked === 'number' &&
          !live.has(checked)
        ) {
          errors.push(
            issue(
              'conflict',
              'unknown_reference',
              'Reference has no live target.',
              entity,
              path
            )
          );
        }
        row[key] = present ? checked : structuredClone(checked);
      } catch (error) {
        if (!(error instanceof StoreError)) {
          throw error;
        }
        errors.push(issue('invalid', error.code, error.message, entity, path));
      }
    }
  }
  return data;
};

type Projection = {
  authored: ComponentData;
  components: ComponentData;
  eid?: number;
  entity: ComposedEntity;
};
// Index authored rows separately so a collision introduced by play can be
// distinguished from a duplicate in the source. Never test a partial swap.
export const constraints = (
  defs: Map<string, Component>,
  rows: Projection[],
  retained: ComponentData[],
  live: Set<number>,
  errors: ReloadDiagnostic[]
) => {
  for (const [name, def] of defs) {
    for (const col of def.columns) {
      if (!col.unique) {
        continue;
      }
      const path = [name, col.name];
      const seen = new Set<ComposedEntity>();
      const check = (authored: boolean) => {
        const values = new Map<string, ComposedEntity | undefined>();
        const symbolic: unknown[] = [],
          numeric: unknown[] = [];
        const add = (data: ComponentData, entity?: ComposedEntity) => {
          const raw = data[name]?.[col.name];
          if (raw == null) {
            return;
          }
          const value = uniqueValue(raw, col);
          const key = uniqueKey(value);
          if (!authored && col.type !== 'eid' && !values.has(key)) {
            if (contains(value, isReference)) {
              symbolic.push(value);
            }
            if (
              contains(
                value,
                v =>
                  typeof v === 'number' &&
                  v > 0 &&
                  Number.isSafeInteger(v) &&
                  !live.has(v)
              )
            ) {
              numeric.push(value);
            }
          }
          const other = values.get(key);
          if (values.has(key) && entity && !seen.has(entity)) {
            const error = issue(
              authored ? 'invalid' : 'conflict',
              'unique_conflict',
              'Another Entity has the same unique value.',
              entity,
              path
            );
            if (other) {
              error.related.push(
                other.provenance[name]?.[col.name]?.winner.location ??
                  other.location
              );
            }
            errors.push(error);
            seen.add(entity);
          }
          if (!values.has(key)) {
            values.set(key, entity);
          }
        };
        if (!authored) {
          for (const data of retained) {
            add(data);
          }
        }
        for (const row of rows) {
          add(authored ? row.authored : row.components, row.entity);
        }
        if (
          symbolic.some(a => numeric.some(b => a !== b && equal(a, b, live)))
        ) {
          errors.push(
            issue(
              'restart_required',
              'unverified_identity',
              'Cannot establish uniqueness before ID allocation.',
              undefined,
              path
            )
          );
        }
      };
      check(true);
      check(false);
    }
  }
};
const contains = (v: unknown, predicate: (v: unknown) => boolean): boolean =>
  predicate(v) ||
  (!!v &&
    typeof v === 'object' &&
    !isReference(v) &&
    Object.values(v).some(child => contains(child, predicate)));

const uniqueValue = (value: unknown, col: Column) =>
  col.caseInsensitive && typeof value === 'string'
    ? value.replaceAll(/[A-Z]/g, s => s.toLowerCase())
    : value;

// Use distinct keys for symbolic References, including inside JSON data.
const uniqueKey = (value: unknown): string => {
  if (isReference(value)) {
    return 'ref:' + JSON.stringify(value.path);
  }
  if (Array.isArray(value)) {
    return '[' + value.map(uniqueKey).join(',') + ']';
  }
  if (value && typeof value === 'object') {
    const data = value as Record<string, unknown>;
    const entries = Object.keys(data)
      .sort()
      .map(k => JSON.stringify(k) + ':' + uniqueKey(data[k]));
    return '{' + entries.join(',') + '}';
  }
  return JSON.stringify(value);
};
