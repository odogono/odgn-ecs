import type { ComponentData } from '../edl/compile';
import type { ComposedEntity, EDLComposition } from '../edl/compose';
import { isReference } from '../edl/grammar-types';
import { walk } from '../edl/references';
import {
  defineFromEDL,
  uniqueKey,
  uniqueValue,
  validateEntitySchema
} from '../edl/validate';
import { StoreError, type Component, type Store } from '../store';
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
    try {
      if (seen.has(id)) {
        throw new StoreError(
          'invalid_definition',
          'Repeated or reserved Component Definition.'
        );
      }
      seen.add(id);
      const next = defineFromEDL(def, old, {
        checkDefaults: true,
        strictTypes: true
      });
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
) =>
  validateEntitySchema(entity, defs, {
    onEidValue: ({ path, value }) => {
      if (!live.has(value)) {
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
    },
    onIssue: found => {
      errors.push({
        ...found.location,
        kind: found.kind,
        message: found.message,
        name: found.entity.name,
        path: found.path,
        provenance: found.provenance,
        related: found.related,
        status: 'invalid'
      });
    },
    resolveProperty: ({ col, component: name, path, present, raw }) => {
      const key = col.name;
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
        return { skip: true, value: undefined };
      }
      const value = reuse
        ? baseline[name]![key]
        : present
          ? walk(raw, (ref, suffix) => {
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
      return { value };
    }
  });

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
