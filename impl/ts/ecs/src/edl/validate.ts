import {
  StoreError,
  normalise,
  validate,
  type Column,
  type Component
} from '../store';
import { cdefToComponent } from '../store/cdef';
import { COLUMN_TYPES } from '../store/component';
import type { CDef, CDefColumnInfo, CDefColumnType } from '../types';
import type { ComponentData } from './compile';
import type { ComposedEntity, EDLContribution } from './compose';
import {
  isReference,
  type EDLComponentDef,
  type EDLLocation
} from './grammar-types';
import { parseEDLDefault } from './helpers';

export type PropertyProvenance = {
  history: EDLContribution[];
  winner: EDLContribution;
};

export type SchemaIssue = {
  entity: ComposedEntity;
  kind: string;
  location: EDLLocation;
  message: string;
  path: string[];
  provenance?: PropertyProvenance;
  related: EDLLocation[];
};

export type ValidateEntitySchemaOptions = {
  /** Skip schema checks for Components not in `defs` (except reserved `edl_definition`). */
  allowUnknownComponents?: boolean;
  /** When false, omitted columns are skipped (e.g. partial Atom mixins). Defaults to true. */
  checkOmittedRequired?: boolean;
  onEidValue?: (info: {
    col: Column;
    component: string;
    entity: ComposedEntity;
    path: string[];
    present: boolean;
    raw: unknown;
    value: number;
  }) => void;
  onIssue: (issue: SchemaIssue) => void;
  onUnknownComponent?: (component: string, entity: ComposedEntity) => void;
  resolveProperty?: (info: {
    col: Column;
    component: string;
    entity: ComposedEntity;
    path: string[];
    present: boolean;
    raw: unknown;
  }) => { skip?: boolean; value: unknown };
};

const FALLBACK_LOCATION: EDLLocation = {
  column: 1,
  line: 1,
  source: '<input>'
};

/**
 * Resolves the winning Provenance, source location and prior-contribution
 * locations for an Entity Component or property path.
 */
export const provenanceFor = (
  entity?: ComposedEntity,
  path: readonly string[] = []
): {
  location: EDLLocation;
  provenance?: PropertyProvenance;
  related: EDLLocation[];
} => {
  const [c, p] = path;
  const provenance =
    c && entity
      ? p
        ? entity.provenance[c]?.[p]
        : entity.componentProvenance[c]
      : undefined;
  const location =
    provenance?.winner.location ??
    (c ? entity?.componentProvenance[c]?.winner.location : undefined) ??
    entity?.location ??
    FALLBACK_LOCATION;
  return {
    location,
    provenance,
    related: provenance?.history.slice(0, -1).map(h => h.location) ?? []
  };
};

/**
 * Checks each non-null column default against its column type without
 * resolving time sentinels (`current_timestamp`, `current_date`, `current_time`).
 */
export const checkComponentDefaults = (
  component: Component
): { col: Column; error: StoreError }[] => {
  const failures: { col: Column; error: StoreError }[] = [];
  for (const col of component.columns) {
    if (col.default == null) {
      continue;
    }
    try {
      normalise({ ...component, columns: [col] }, { [col.name]: col.default });
    } catch (error) {
      if (!(error instanceof StoreError)) {
        throw error;
      }
      failures.push({ col, error });
    }
  }
  return failures;
};

/**
 * Converts and validates an EDL `def` block into a Store `Component` without
 * opening a World. Throws `StoreError` when reserved or invalid.
 */
export const defineFromEDL = (
  def: EDLComponentDef,
  existing?: Component,
  options: { checkDefaults?: boolean; strictTypes?: boolean } = {}
): Component => {
  const { checkDefaults = false, strictTypes = true } = options;
  if (def.id === 'edl_definition') {
    throw new StoreError(
      'invalid_definition',
      'Repeated or reserved Component Definition.'
    );
  }
  const cdef: CDef = {
    columns: (def.columns || []).map(c => ({
      default:
        typeof c.default === 'string'
          ? parseEDLDefault(c.default)
          : (c.default as CDefColumnInfo['default']),
      foreignKey: c.foreignKey,
      isIndexed: c.isIndexed,
      isUnique: c.isUnique,
      name: c.name,
      optional: c.optional,
      type: c.type as CDefColumnType,
      values: c.values
    })),
    hash: '',
    id: def.id
  };
  const next = cdefToComponent(cdef, existing?.playState, existing?.buildable);
  validate(next);
  if (strictTypes) {
    for (const col of def.columns) {
      if (!COLUMN_TYPES.some(t => t === col.type)) {
        throw new StoreError(
          'invalid_definition',
          `Unknown column type '${col.type}'.`
        );
      }
    }
  }
  if (checkDefaults) {
    const first = checkComponentDefaults(next)[0];
    if (first) {
      throw first.error;
    }
  }
  return next;
};

/**
 * Validates one composed Entity (or Atom) against `defs` without a World,
 * reporting Store-kind issues positioned by Provenance and returning the
 * materialised Component rows.
 */
export const validateEntitySchema = (
  entity: ComposedEntity,
  defs: ReadonlyMap<string, Component>,
  options: ValidateEntitySchemaOptions
): ComponentData => {
  const {
    allowUnknownComponents = false,
    checkOmittedRequired = true,
    onEidValue,
    onIssue,
    onUnknownComponent,
    resolveProperty
  } = options;

  const emit = (kind: string, message: string, path: string[]) => {
    const { location, provenance, related } = provenanceFor(entity, path);
    onIssue({ entity, kind, location, message, path, provenance, related });
  };

  const data: ComponentData = Object.create(null);
  for (const [name, fields] of Object.entries(entity.components)) {
    const def = defs.get(name);
    if (!def || name === 'edl_definition') {
      if (name !== 'edl_definition' && allowUnknownComponents) {
        onUnknownComponent?.(name, entity);
        continue;
      }
      emit('unknown_component', 'Unknown or reserved Component.', [name]);
      continue;
    }
    for (const field of Object.keys(fields)) {
      if (!def.columns.some(col => col.name === field)) {
        emit('unknown_property', 'Unknown Component property.', [name, field]);
      }
    }
    const row: Record<string, unknown> = Object.create(null);
    data[name] = row;
    for (const col of def.columns) {
      const key = col.name;
      const path = [name, key];
      const present = Object.hasOwn(fields, key);
      if (!present && !checkOmittedRequired) {
        continue;
      }
      const raw = present ? fields[key] : undefined;
      const resolved = resolveProperty
        ? resolveProperty({ col, component: name, entity, path, present, raw })
        : { value: raw };
      if (resolved.skip) {
        continue;
      }
      const value = resolved.value;
      try {
        // Unknown IDs stay symbolic. Only a numeric destination can receive one.
        const symbolic =
          isReference(value) && ['int', 'eid', 'float'].includes(col.type);
        const checked = symbolic
          ? value
          : normalise({ ...def, columns: [col] }, { [key]: value })[0];
        if (col.type === 'eid' && typeof checked === 'number') {
          onEidValue?.({
            col,
            component: name,
            entity,
            path,
            present,
            raw,
            value: checked
          });
        }
        row[key] = present ? checked : structuredClone(checked);
      } catch (error) {
        if (!(error instanceof StoreError)) {
          throw error;
        }
        emit(error.code, error.message, path);
      }
    }
  }
  return data;
};

/** Normalises a column value for uniqueness comparison, applying ASCII case folding. */
export const uniqueValue = (value: unknown, col: Column) =>
  col.caseInsensitive && typeof value === 'string'
    ? value.replaceAll(/[A-Z]/g, s => s.toLowerCase())
    : value;

/** Canonical structural key for unique values, keeping symbolic References distinct from strings. */
export const uniqueKey = (value: unknown): string => {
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
