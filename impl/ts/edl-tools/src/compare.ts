import { readFileSync } from 'node:fs';
import { resolve as resolvePath } from 'node:path';

import {
  composeEDL,
  isReference,
  type ComposedEntity,
  type EDLComposition,
  type EDLContribution,
  type EDLLocation
} from '@odgn/ecs/edl';
import {
  compareCodePoints,
  defineFromEDL,
  type ComponentData,
  type EDLComponentDef
} from '@odgn/ecs/internal/edl';
import type { Component } from '@odgn/ecs/store';

import {
  canonicalKey,
  compareCatalogues,
  projectComposition,
  projectPath,
  referenceKey,
  referencePaths,
  valueDeltas,
  type CompareValueState,
  type Renames,
  type ValueDelta
} from './compare-values';
import { displayPath } from './paths';

export const COMPARE_OUTPUT_VERSION = 1;

export const PREFLIGHT_NOTE =
  'Detecting conflicts with play requires Preflight against the live World.';

export type { CompareValueState } from './compare-values';

export type OriginRef = {
  assignment?: CompareValueState;
  kind: EDLContribution['kind'];
  location: EDLLocation;
  name?: string;
  path?: string[];
  via?: string[];
};

export type DefinitionColumnSpec = {
  default: unknown;
  name: string;
  optional: boolean;
  type: string;
  unique: boolean;
};

export type DefinitionSnapshot = {
  columns: DefinitionColumnSpec[];
  location?: EDLLocation;
  name: string;
};

export type DefinitionColumnChange = {
  after?: DefinitionColumnSpec;
  before?: DefinitionColumnSpec;
  kind: 'added' | 'changed' | 'removed';
  name: string;
};

export type DefinitionChange = {
  columns: DefinitionColumnChange[];
  leftLocation?: EDLLocation;
  name: string;
  rightLocation?: EDLLocation;
};

export type LineageChange = {
  from: string[];
  leftLocation: EDLLocation;
  name: string;
  rightLocation: EDLLocation;
  to: string[];
};

export type ProvenanceChange = {
  component?: string;
  from: OriginRef[];
  kind: 'entity' | 'atom';
  name: string;
  property?: string;
  to: OriginRef[];
};

export type ElementChange = ValueDelta & {
  leftEarlier: OriginRef[];
  leftOrigin?: OriginRef;
  rightEarlier: OriginRef[];
  rightOrigin?: OriginRef;
};
export type PropertyChange = {
  after: CompareValueState;
  before: CompareValueState;
  component: string;
  componentAction?: 'added' | 'removed';
  elements?: ElementChange[];
  leftEarlier: OriginRef[];
  leftOrigin?: OriginRef;
  property?: string;
  rightEarlier: OriginRef[];
  rightOrigin?: OriginRef;
};

export type EntitySnapshot = {
  components: ComponentData;
  extends: string[];
  location: EDLLocation;
  name: string;
  referencePaths?: string[][];
};

export type AnonymousSnapshot = {
  components: ComponentData;
  extends: string[];
  location: EDLLocation;
  referencePaths?: string[][];
};

export type EntityRename = {
  from: string;
  leftLocation: EDLLocation;
  rightLocation: EDLLocation;
  to: string;
};

export type EntityChange = {
  changes: PropertyChange[];
  from?: string;
  leftLocation: EDLLocation;
  name: string;
  rightLocation: EDLLocation;
};

export type AtomChange = {
  changes: PropertyChange[];
  leftLocation: EDLLocation;
  name: string;
  rightLocation: EDLLocation;
};

export type UnchangedOverride = {
  entity: string;
  winner: OriginRef;
};

export type PropertyChangeGroup = {
  after: CompareValueState;
  before: CompareValueState;
  component: string;
  componentAction?: 'added' | 'removed';
  entities: string[];
  leftEarlier: OriginRef[];
  leftOrigin?: OriginRef;
  path?: string[];
  property?: string;
  rightEarlier: OriginRef[];
  rightOrigin?: OriginRef;
  unchanged: UnchangedOverride[];
};

export type CompareOptions = {
  cwd?: string;
  includeCatalogue?: boolean;
  includeProvenance?: boolean;
};
export type CompareResult = {
  anonymous: {
    added: AnonymousSnapshot[];
    removed: AnonymousSnapshot[];
  };
  atoms: {
    added: EntitySnapshot[];
    changed: AtomChange[];
    lineageChanges: LineageChange[];
    removed: EntitySnapshot[];
  };
  catalogue?: ValueDelta[];
  definitions: {
    added: DefinitionSnapshot[];
    changed: DefinitionChange[];
    removed: DefinitionSnapshot[];
  };
  entities: {
    added: EntitySnapshot[];
    changed: EntityChange[];
    groups: PropertyChangeGroup[];
    lineageChanges: LineageChange[];
    removed: EntitySnapshot[];
    renamed: EntityRename[];
  };
  hasDifferences: boolean;
  left: string;
  note: string;
  provenance: ProvenanceChange[];
  right: string;
  version: number;
};

// -- Structural value comparison & canonical keys -----------------------------

const stateKey = (state: CompareValueState): string =>
  state.present ? `val:${canonicalKey(state.value)}` : 'absent';

const sameList = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && a.every((v, i) => v === b[i]);

const cloneValue = (value: unknown): unknown => {
  if (isReference(value)) {
    return value.path;
  }
  if (Array.isArray(value)) {
    return value.map(cloneValue);
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = Object.create(null);
    for (const key of Object.keys(value).sort(compareCodePoints)) {
      out[key] = cloneValue((value as Record<string, unknown>)[key]);
    }
    return out;
  }
  return value === 0 ? 0 : value;
};

const cloneComponents = (components: ComponentData): ComponentData => {
  const out: ComponentData = Object.create(null);
  for (const comp of Object.keys(components).sort(compareCodePoints)) {
    const fields = components[comp]!;
    const copied: Record<string, unknown> = Object.create(null);
    for (const prop of Object.keys(fields).sort(compareCodePoints)) {
      copied[prop] = cloneValue(fields[prop]);
    }
    out[comp] = copied;
  }
  return out;
};

// -- Provenance & Reference-target tracing ------------------------------------

const toOrigin = (
  contribution: EDLContribution,
  via?: string[]
): OriginRef => ({
  kind: contribution.kind,
  location: contribution.location,
  ...(contribution.name !== undefined ? { name: contribution.name } : {}),
  ...(via && via.length > 0 ? { via } : {})
});

// Follow the original expression at a changed leaf, including References to
// entire Components, subtrees and other References.
const traceSupplier = (
  contribution: EDLContribution,
  namedEntities: ReadonlyMap<string, ComposedEntity>,
  path: readonly string[] = [],
  earlier?: OriginRef[]
): OriginRef => {
  let current = contribution;
  let value = current.value;
  let keys = [...path];
  const via: string[] = [];
  const seen = new Set<EDLContribution>();
  while (true) {
    if (isReference(value)) {
      const ref = value.path;
      const [name, component, ...steps] = ref.slice(1).split('.');
      if (!component) {
        break;
      }
      keys = [...steps, ...keys];
      const property = keys.shift();
      const next = property
        ? namedEntities.get(name!)?.provenance[component]?.[property]
        : undefined;
      if (!next || seen.has(next.winner)) {
        break;
      }
      seen.add(next.winner);
      via.push(ref);
      if (earlier) {
        for (const previous of next.history.slice(0, -1)) {
          earlier.push(toOrigin(previous, [...via]));
        }
      }
      current = next.winner;
      value = current.value;
    } else if (keys.length && value && typeof value === 'object') {
      value = (value as Record<string, unknown>)[keys.shift()!];
    } else {
      break;
    }
  }
  return toOrigin(current, via);
};
// -- Definitions comparison ---------------------------------------------------

const normaliseDefinition = (def: EDLComponentDef): DefinitionSnapshot => {
  try {
    const comp = defineFromEDL(def, undefined, { checkDefaults: false });
    return {
      columns: comp.columns.map(col => ({
        default: cloneValue(col.default),
        name: col.name,
        optional: col.optional,
        type: col.type,
        unique: col.unique
      })),
      location: def.location,
      name: def.id
    };
  } catch {
    return {
      columns: def.columns.map(col => ({
        default: cloneValue(col.default ?? null),
        name: col.name,
        optional: col.optional !== false,
        type: col.type,
        unique: col.isUnique === true
      })),
      location: def.location,
      name: def.id
    };
  }
};

const compareDefinitions = (
  left: readonly EDLComponentDef[],
  right: readonly EDLComponentDef[]
): CompareResult['definitions'] => {
  const leftByName = new Map(left.map(d => [d.id, normaliseDefinition(d)]));
  const rightByName = new Map(right.map(d => [d.id, normaliseDefinition(d)]));
  const allNames = [
    ...new Set([...leftByName.keys(), ...rightByName.keys()])
  ].sort(compareCodePoints);

  const added: DefinitionSnapshot[] = [];
  const removed: DefinitionSnapshot[] = [];
  const changed: DefinitionChange[] = [];

  for (const name of allNames) {
    const l = leftByName.get(name);
    const r = rightByName.get(name);
    if (!l && r) {
      added.push(r);
      continue;
    }
    if (l && !r) {
      removed.push(l);
      continue;
    }
    if (!l || !r) {
      continue;
    }
    const leftCols = new Map(l.columns.map(c => [c.name, c]));
    const rightCols = new Map(r.columns.map(c => [c.name, c]));
    const colNames = [
      ...new Set([...leftCols.keys(), ...rightCols.keys()])
    ].sort(compareCodePoints);
    const colChanges: DefinitionColumnChange[] = [];
    for (const colName of colNames) {
      const lc = leftCols.get(colName);
      const rc = rightCols.get(colName);
      if (!lc && rc) {
        colChanges.push({ after: rc, kind: 'added', name: colName });
      } else if (lc && !rc) {
        colChanges.push({ before: lc, kind: 'removed', name: colName });
      } else if (
        lc &&
        rc &&
        (lc.type !== rc.type ||
          lc.optional !== rc.optional ||
          lc.unique !== rc.unique ||
          canonicalKey(lc.default) !== canonicalKey(rc.default))
      ) {
        colChanges.push({
          after: rc,
          before: lc,
          kind: 'changed',
          name: colName
        });
      }
    }
    if (colChanges.length > 0) {
      changed.push({
        columns: colChanges,
        leftLocation: l.location,
        name,
        rightLocation: r.location
      });
    }
  }

  return { added, changed, removed };
};

// -- Entity / Atom component comparison ---------------------------------------

type SourceContext = {
  dir?: string;
  entities: ReadonlyMap<string, ComposedEntity>;
  entry?: string;
};
type Context = {
  left: SourceContext;
  provenance: ProvenanceChange[];
  renames: Renames;
  right: SourceContext;
};

type History = ComposedEntity['componentProvenance'][string];

// Comparing two entry points gives their declarations the same role. A file
// can also be the left entry and an include on the right (generated EDL).
const sameSource = (a: string, b: string, context: Context) =>
  (a === context.left.entry && b === context.right.entry) ||
  projectPath(a, context.left.dir) === projectPath(b, context.right.dir);

const originKey = (origin: OriginRef, renames?: Renames) => [
  origin.kind,
  origin.name && origin.kind !== 'atom'
    ? (renames?.get(origin.name) ?? origin.name)
    : origin.name,
  origin.path,
  origin.via?.map(ref => referenceKey(ref, renames))
];

const originHistory = (
  history: History,
  entities: SourceContext['entities'],
  effective: unknown
) => {
  const origins: OriginRef[] = history.history.map(h => ({
    ...toOrigin(h),
    assignment: serialiseValueState({ present: true, value: h.value })
  }));
  // Walk effective leaves, then trace the same path through the original
  // expression. A Reference may itself have expanded into a list or map.
  const visit = (value: unknown, path: string[]) => {
    if (value && typeof value === 'object' && !isReference(value)) {
      const keys = Object.keys(value).sort(compareCodePoints);
      if (keys.length) {
        for (const key of keys) {
          visit((value as Record<string, unknown>)[key], [...path, key]);
        }
        return;
      }
    }
    const supplier = traceSupplier(history.winner, entities, path);
    if (supplier.via) {
      origins.push(path.length ? { ...supplier, path } : supplier);
    }
  };
  visit(effective, []);
  return origins;
};

const changeOrigins = (
  left: History | undefined,
  right: History | undefined,
  context: Context,
  { after, before, path }: ValueDelta
) => {
  const leftEarlier = left?.history.slice(0, -1).map(h => toOrigin(h)) ?? [];
  const rightEarlier = right?.history.slice(0, -1).map(h => toOrigin(h)) ?? [];
  return {
    leftEarlier,
    leftOrigin:
      left && before.present
        ? traceSupplier(left.winner, context.left.entities, path, leftEarlier)
        : undefined,
    rightEarlier,
    rightOrigin:
      right && after.present
        ? traceSupplier(
            right.winner,
            context.right.entities,
            path,
            rightEarlier
          )
        : undefined
  };
};

const historyKey = (history: History, items: OriginRef[], renames?: Renames) =>
  JSON.stringify([
    items.map(o => originKey(o, renames)),
    history.history.map(h => canonicalKey(h.value, renames))
  ]);

const compareEntityComponents = (
  left: ComposedEntity,
  right: ComposedEntity,
  context: Context,
  kind: 'atom' | 'entity'
): PropertyChange[] => {
  const { provenance, renames } = context;
  const initialOrigins = provenance.length;
  const changes: PropertyChange[] = [];
  const names = [
    ...new Set([
      ...Object.keys(left.components),
      ...Object.keys(right.components)
    ])
  ].sort(compareCodePoints);
  for (const component of names) {
    const a = left.components[component];
    const b = right.components[component];
    const keys = [
      ...new Set([...Object.keys(a ?? {}), ...Object.keys(b ?? {})])
    ].sort(compareCodePoints);
    const properties = keys.length ? keys : [undefined];
    for (const property of properties) {
      const l =
        property === undefined
          ? left.componentProvenance[component]
          : left.provenance[component]?.[property];
      const r =
        property === undefined
          ? right.componentProvenance[component]
          : right.provenance[component]?.[property];
      const field = (data: typeof a): CompareValueState =>
        data && (property === undefined || Object.hasOwn(data, property))
          ? {
              present: true,
              value: property === undefined ? data : data[property]
            }
          : { present: false };
      const before = field(a);
      const after = field(b);
      const deltas = valueDeltas(before, after, renames);
      if (!deltas.length) {
        if (l && r && before.present && after.present) {
          const from = originHistory(l, context.left.entities, before.value);
          const to = originHistory(r, context.right.entities, after.value);
          if (
            historyKey(l, from, renames) !== historyKey(r, to) ||
            from.some(
              (o, i) =>
                !sameSource(o.location.source, to[i]!.location.source, context)
            )
          ) {
            provenance.push({
              component,
              from,
              kind,
              name: right.name!,
              property,
              to
            });
          }
        }
        continue;
      }
      const elements = deltas
        .filter(d => d.path.length)
        .map(d => ({ ...d, ...changeOrigins(l, r, context, d) }));
      changes.push({
        after,
        before,
        component,
        property,
        ...(!a
          ? { componentAction: 'added' as const }
          : !b
            ? { componentAction: 'removed' as const }
            : {}),
        ...(elements.length ? { elements } : {}),
        ...changeOrigins(l, r, context, { after, before, path: [] })
      });
    }
  }
  // Empty declarations and declarations with only inherited properties can
  // move without moving a property assignment of their own.
  if (
    provenance.length === initialOrigins &&
    !changes.length &&
    !sameSource(left.location.source, right.location.source, context)
  ) {
    provenance.push({
      from: [{ kind, location: left.location, name: left.name }],
      kind,
      name: right.name!,
      to: [{ kind, location: right.location, name: right.name }]
    });
  }
  return changes;
};

// -- Grouping effective changes by winning declaration ------------------------

const originIdentityKey = (origin?: OriginRef): string =>
  origin
    ? JSON.stringify([
        origin.kind,
        origin.name ?? null,
        origin.location.source,
        origin.location.line,
        origin.location.column
      ])
    : 'none';

const buildPropertyGroups = (
  matchedPairs: readonly {
    left: ComposedEntity & { name: string };
    right: ComposedEntity & { name: string };
  }[],
  entityChanges: readonly EntityChange[],
  rightEntities: ReadonlyMap<string, ComposedEntity>
): PropertyChangeGroup[] => {
  type GroupEntry = {
    after: CompareValueState;
    before: CompareValueState;
    component: string;
    componentAction?: 'added' | 'removed';
    entities: string[];
    leftEarlier: Map<string, OriginRef>;
    leftOrigin?: OriginRef;
    path?: string[];
    property?: string;
    rightEarlier: Map<string, OriginRef>;
    rightOrigin?: OriginRef;
  };

  const groups = new Map<string, GroupEntry>();
  const changedByEntityProp = new Set<string>();

  for (const ec of entityChanges) {
    for (const property of ec.changes) {
      for (const element of property.elements ?? [undefined]) {
        const change = element ? { ...property, ...element } : property;
        const propKey = `${ec.name}\0${change.component}\0${change.property ?? ''}`;
        changedByEntityProp.add(propKey);
        const groupKey = [
          JSON.stringify(element?.path),
          change.component,
          change.property ?? '',
          change.componentAction ?? '',
          stateKey(change.before),
          stateKey(change.after),
          originIdentityKey(change.leftOrigin),
          originIdentityKey(change.rightOrigin)
        ].join('\0');

        let entry = groups.get(groupKey);
        if (!entry) {
          entry = {
            after: change.after,
            before: change.before,
            component: change.component,
            componentAction: change.componentAction,
            entities: [],
            leftEarlier: new Map(),
            leftOrigin: change.leftOrigin,
            path: element?.path,
            property: change.property,
            rightEarlier: new Map(),
            rightOrigin: change.rightOrigin
          };
          groups.set(groupKey, entry);
        } else {
          if (
            entry.rightOrigin?.via &&
            change.rightOrigin &&
            !change.rightOrigin.via
          ) {
            entry.rightOrigin = change.rightOrigin;
          }
          if (
            entry.leftOrigin?.via &&
            change.leftOrigin &&
            !change.leftOrigin.via
          ) {
            entry.leftOrigin = change.leftOrigin;
          }
        }
        entry.entities.push(ec.name);
        for (const prior of change.leftEarlier) {
          entry.leftEarlier.set(originIdentityKey(prior), prior);
        }
        for (const prior of change.rightEarlier) {
          entry.rightEarlier.set(originIdentityKey(prior), prior);
        }
      }
    }
  }
  const out: PropertyChangeGroup[] = [];
  for (const entry of groups.values()) {
    // Identify matched Entities that inherited from the same Atom for this
    // property/component but remained unchanged because another declaration won.
    const unchanged: UnchangedOverride[] = [];
    const sourceAtom =
      entry.rightOrigin?.kind === 'atom'
        ? entry.rightOrigin.name
        : entry.leftOrigin?.kind === 'atom'
          ? entry.leftOrigin.name
          : undefined;

    if (sourceAtom) {
      for (const { left, right } of matchedPairs) {
        const propKey = `${right.name}\0${entry.component}\0${entry.property ?? ''}`;
        if (changedByEntityProp.has(propKey)) {
          continue;
        }
        const rHist = entry.property
          ? right.provenance[entry.component]?.[entry.property]
          : right.componentProvenance[entry.component];
        const lHist = entry.property
          ? left.provenance[entry.component]?.[entry.property]
          : left.componentProvenance[entry.component];
        const inheritedAtom =
          rHist?.history.some(
            h => h.kind === 'atom' && h.name === sourceAtom
          ) ||
          lHist?.history.some(h => h.kind === 'atom' && h.name === sourceAtom);
        if (!inheritedAtom) {
          continue;
        }
        const winningContribution = rHist?.winner ?? lHist?.winner;
        if (
          winningContribution &&
          !(
            winningContribution.kind === 'atom' &&
            winningContribution.name === sourceAtom
          )
        ) {
          unchanged.push({
            entity: right.name,
            winner: entry.property
              ? traceSupplier(winningContribution, rightEntities)
              : toOrigin(winningContribution)
          });
        }
      }
    }

    entry.entities.sort(compareCodePoints);
    unchanged.sort((a, b) => compareCodePoints(a.entity, b.entity));

    out.push({
      ...(entry.path ? { path: entry.path } : {}),
      after: serialiseValueState(entry.after),
      before: serialiseValueState(entry.before),
      component: entry.component,
      ...(entry.componentAction
        ? { componentAction: entry.componentAction }
        : {}),
      entities: entry.entities,
      leftEarlier: [...entry.leftEarlier.values()],
      ...(entry.leftOrigin ? { leftOrigin: entry.leftOrigin } : {}),
      ...(entry.property !== undefined ? { property: entry.property } : {}),
      rightEarlier: [...entry.rightEarlier.values()],
      ...(entry.rightOrigin ? { rightOrigin: entry.rightOrigin } : {}),
      unchanged
    });
  }

  out.sort(
    (a, b) =>
      compareCodePoints(a.component, b.component) ||
      compareCodePoints(a.property ?? '', b.property ?? '') ||
      compareCodePoints(a.entities[0] ?? '', b.entities[0] ?? '')
  );
  return out;
};

const serialiseValueState = (state: CompareValueState): CompareValueState => {
  if (!state.present) {
    return { present: false };
  }
  if (isReference(state.value)) {
    return { present: true, reference: true, value: state.value.path };
  }
  return {
    present: true,
    value: cloneValue(state.value),
    ...referencePaths(state.value)
  };
};

const serialisePropertyChange = (change: PropertyChange): PropertyChange => ({
  ...change,
  ...(change.elements
    ? {
        elements: change.elements.map(e => ({
          ...e,
          after: serialiseValueState(e.after),
          before: serialiseValueState(e.before)
        }))
      }
    : {}),
  after: serialiseValueState(change.after),
  before: serialiseValueState(change.before)
});

const snapshot = (entity: ComposedEntity): AnonymousSnapshot => ({
  components: cloneComponents(entity.components),
  ...referencePaths(entity.components),
  extends: [...entity.extends],
  location: entity.location
});

// -- Anonymous Entities (multiset comparison, ignoring order & locations) -----

const anonymousFingerprint = (
  entity: ComposedEntity,
  renames?: Renames
): string =>
  JSON.stringify({
    components: canonicalKey(entity.components, renames),
    extends: entity.extends
  });

const compareAnonymous = (
  left: readonly ComposedEntity[],
  right: readonly ComposedEntity[],
  renames: Renames
): CompareResult['anonymous'] => {
  const leftBuckets = new Map<string, ComposedEntity[]>();
  for (const entity of left) {
    const key = anonymousFingerprint(entity, renames);
    const list = leftBuckets.get(key) ?? [];
    list.push(entity);
    leftBuckets.set(key, list);
  }

  const added: AnonymousSnapshot[] = [];
  for (const entity of right) {
    const key = anonymousFingerprint(entity);
    const bucket = leftBuckets.get(key);
    if (bucket && bucket.length > 0) {
      bucket.shift();
    } else {
      added.push(snapshot(entity));
    }
  }

  const removed: AnonymousSnapshot[] = [];
  for (const entity of left) {
    const key = anonymousFingerprint(entity, renames);
    const bucket = leftBuckets.get(key);
    if (bucket && bucket.length > 0 && bucket[0] === entity) {
      bucket.shift();
      removed.push(snapshot(entity));
    }
  }

  return { added, removed };
};

// -- Atoms comparison ---------------------------------------------------------

const compareAtoms = (
  leftAtoms: readonly (ComposedEntity & { name: string })[],
  rightAtoms: readonly (ComposedEntity & { name: string })[],
  context: Context
): CompareResult['atoms'] => {
  const leftByName = new Map(leftAtoms.map(a => [a.name, a]));
  const rightByName = new Map(rightAtoms.map(a => [a.name, a]));
  const names = [
    ...new Set([...leftByName.keys(), ...rightByName.keys()])
  ].sort(compareCodePoints);

  const added: EntitySnapshot[] = [];
  const removed: EntitySnapshot[] = [];
  const changed: AtomChange[] = [];
  const lineageChanges: LineageChange[] = [];

  for (const name of names) {
    const l = leftByName.get(name);
    const r = rightByName.get(name);
    if (!l && r) {
      added.push({ ...snapshot(r), name });
      continue;
    }
    if (l && !r) {
      removed.push({ ...snapshot(l), name });
      continue;
    }
    if (!l || !r) {
      continue;
    }
    if (!sameList(l.extends, r.extends)) {
      lineageChanges.push({
        from: [...l.extends],
        leftLocation: l.location,
        name,
        rightLocation: r.location,
        to: [...r.extends]
      });
    }
    const changes = compareEntityComponents(l, r, context, 'atom');
    if (changes.length > 0) {
      changed.push({
        changes: changes.map(serialisePropertyChange),
        leftLocation: l.location,
        name,
        rightLocation: r.location
      });
    }
  }

  return { added, changed, lineageChanges, removed };
};

// -- Public Comparison API ----------------------------------------------------

/** Compares two composed EDL snapshots and produces a full Comparison. */
export const compareCompositions = (
  left: EDLComposition,
  right: EDLComposition,
  options: CompareOptions & {
    left?: string;
    leftCatalogue?: readonly Component[];
    leftDir?: string;
    right?: string;
    rightCatalogue?: readonly Component[];
    rightDir?: string;
  } = {}
): CompareResult => {
  if (
    options.includeCatalogue &&
    (!options.leftCatalogue || !options.rightCatalogue)
  ) {
    const missing = [
      !options.leftCatalogue && 'left',
      !options.rightCatalogue && 'right'
    ]
      .filter(Boolean)
      .join(' and ');
    throw new Error(
      `Comparing Component catalogues requires a catalogue on the ${missing} side.`
    );
  }
  const leftProject = projectComposition(left, options.leftDir);
  const rightProject = projectComposition(right, options.rightDir);
  const leftNamed = new Map<string, ComposedEntity & { name: string }>();
  const leftAnonymous: ComposedEntity[] = [];
  for (const entity of leftProject.entities) {
    if (entity.name) {
      leftNamed.set(entity.name, entity as ComposedEntity & { name: string });
    } else {
      leftAnonymous.push(entity);
    }
  }

  const rightNamed = new Map<string, ComposedEntity & { name: string }>();
  const rightAnonymous: ComposedEntity[] = [];
  for (const entity of rightProject.entities) {
    if (entity.name) {
      rightNamed.set(entity.name, entity as ComposedEntity & { name: string });
    } else {
      rightAnonymous.push(entity);
    }
  }

  // Match named Entities: exact name first, then follow `was` when the old
  // name exists on the left and is gone from the right.
  const matchedPairs: {
    from?: string;
    left: ComposedEntity & { name: string };
    right: ComposedEntity & { name: string };
  }[] = [];
  const matchedLeft = new Set<string>();
  const matchedRight = new Set<string>();
  const renamed: EntityRename[] = [];

  const cwd = options.cwd ?? process.cwd();
  const claim = (e: ComposedEntity) =>
    `'${e.name}' at ${formatLocation(e.location, cwd)}`;
  const claims = new Map<string, ComposedEntity>();
  for (const entity of rightNamed.values()) {
    if (
      !entity.was ||
      !leftNamed.has(entity.was) ||
      rightNamed.has(entity.was)
    ) {
      continue;
    }
    const previous = claims.get(entity.was);
    if (previous) {
      throw new Error(
        `Ambiguous rename of '${entity.was}' claimed by ${claim(previous)} and ${claim(entity)}.`
      );
    }
    if (leftNamed.has(entity.name)) {
      throw new Error(
        `Ambiguous rename of '${entity.was}' to ${claim(entity)}: the left input already contains '${entity.name}' at ${formatLocation(leftNamed.get(entity.name)!.location, cwd)}.`
      );
    }
    claims.set(entity.was, entity);
  }

  for (const name of [...rightNamed.keys()].sort(compareCodePoints)) {
    const l = leftNamed.get(name);
    if (l) {
      matchedPairs.push({ left: l, right: rightNamed.get(name)! });
      matchedLeft.add(name);
      matchedRight.add(name);
    }
  }

  for (const name of [...rightNamed.keys()].sort(compareCodePoints)) {
    if (matchedRight.has(name)) {
      continue;
    }
    const r = rightNamed.get(name)!;
    if (
      r.was &&
      leftNamed.has(r.was) &&
      !rightNamed.has(r.was) &&
      !matchedLeft.has(r.was)
    ) {
      const l = leftNamed.get(r.was)!;
      matchedPairs.push({ from: r.was, left: l, right: r });
      matchedLeft.add(r.was);
      matchedRight.add(name);
      renamed.push({
        from: r.was,
        leftLocation: l.location,
        rightLocation: r.location,
        to: name
      });
    }
  }

  const addedEntities: EntitySnapshot[] = [];
  for (const name of [...rightNamed.keys()].sort(compareCodePoints)) {
    if (!matchedRight.has(name)) {
      const r = rightNamed.get(name)!;
      addedEntities.push({ ...snapshot(r), name });
    }
  }

  const removedEntities: EntitySnapshot[] = [];
  for (const name of [...leftNamed.keys()].sort(compareCodePoints)) {
    if (!matchedLeft.has(name)) {
      const l = leftNamed.get(name)!;
      removedEntities.push({ ...snapshot(l), name });
    }
  }

  const context: Context = {
    left: { dir: leftProject.dir, entities: leftNamed, entry: left.path },
    provenance: [],
    renames: new Map(renamed.map(({ from, to }) => [from, to])),
    right: { dir: rightProject.dir, entities: rightNamed, entry: right.path }
  };
  const entityChangesRaw: EntityChange[] = [];
  const entityLineageChanges: LineageChange[] = [];

  matchedPairs.sort((a, b) => compareCodePoints(a.right.name, b.right.name));
  for (const { from, left: l, right: r } of matchedPairs) {
    if (!sameList(l.extends, r.extends)) {
      entityLineageChanges.push({
        from: [...l.extends],
        leftLocation: l.location,
        name: r.name,
        rightLocation: r.location,
        to: [...r.extends]
      });
    }
    const changes = compareEntityComponents(l, r, context, 'entity');
    if (changes.length > 0) {
      entityChangesRaw.push({
        changes,
        ...(from ? { from } : {}),
        leftLocation: l.location,
        name: r.name,
        rightLocation: r.location
      });
    }
  }

  const groups = buildPropertyGroups(
    matchedPairs,
    entityChangesRaw,
    rightNamed
  );
  const changedEntities: EntityChange[] = entityChangesRaw.map(ec => ({
    ...ec,
    changes: ec.changes.map(serialisePropertyChange)
  }));

  const definitions = compareDefinitions(left.definitions, right.definitions);
  const atoms = compareAtoms(leftProject.atoms, rightProject.atoms, context);
  const anonymous = compareAnonymous(
    leftAnonymous,
    rightAnonymous,
    context.renames
  );
  const catalogue =
    options.leftCatalogue && options.rightCatalogue
      ? compareCatalogues(options.leftCatalogue, options.rightCatalogue)
      : undefined;

  const hasDifferences =
    (!!options.includeCatalogue && !!catalogue?.length) ||
    (!!options.includeProvenance && context.provenance.length > 0) ||
    definitions.added.length > 0 ||
    definitions.removed.length > 0 ||
    definitions.changed.length > 0 ||
    atoms.added.length > 0 ||
    atoms.removed.length > 0 ||
    atoms.changed.length > 0 ||
    atoms.lineageChanges.length > 0 ||
    addedEntities.length > 0 ||
    removedEntities.length > 0 ||
    renamed.length > 0 ||
    changedEntities.length > 0 ||
    entityLineageChanges.length > 0 ||
    anonymous.added.length > 0 ||
    anonymous.removed.length > 0;

  return {
    anonymous,
    atoms,
    catalogue,
    definitions,
    entities: {
      added: addedEntities,
      changed: changedEntities,
      groups,
      lineageChanges: entityLineageChanges,
      removed: removedEntities,
      renamed
    },
    hasDifferences,
    left: options.left ?? left.path ?? '<left>',
    note: PREFLIGHT_NOTE,
    provenance: context.provenance,
    right: options.right ?? right.path ?? '<right>',
    version: COMPARE_OUTPUT_VERSION
  };
};

export type CompareSideInput = {
  catalogue?: readonly Component[];
  path?: string;
  projectDir?: string;
  readFile?: (file: string) => string;
  roots?: Readonly<Record<string, string>>;
  text?: string;
};

const defaultReadFile = (file: string) => readFileSync(file, 'utf8');

/** Composes two EDL entry points and compares their effective values. */
export const compareEntries = (
  left: CompareSideInput,
  right: CompareSideInput,
  options: CompareOptions = {}
): CompareResult => {
  const readLeft = left.readFile ?? defaultReadFile;
  const readRight = right.readFile ?? defaultReadFile;
  const leftPath = left.path ? resolvePath(left.path) : undefined;
  const rightPath = right.path ? resolvePath(right.path) : undefined;
  const leftText = left.text !== undefined ? left.text : readLeft(leftPath!);
  const rightText =
    right.text !== undefined ? right.text : readRight(rightPath!);

  const leftComp = composeEDL(leftText, {
    path: leftPath,
    readFile: readLeft,
    roots: left.roots
  });
  const rightComp = composeEDL(rightText, {
    path: rightPath,
    readFile: readRight,
    roots: right.roots
  });

  return compareCompositions(leftComp, rightComp, {
    ...options,
    left: leftPath ?? '<left>',
    leftCatalogue: left.catalogue,
    leftDir: left.projectDir,
    right: rightPath ?? '<right>',
    rightCatalogue: right.catalogue,
    rightDir: right.projectDir
  });
};

// -- Human & JSON formatting --------------------------------------------------

const formatLocation = (loc: EDLLocation, cwd: string): string =>
  `${displayPath(loc.source, cwd)}:${loc.line}:${loc.column}`;

const formatElementPath = (path?: string[]) =>
  path
    ?.map(key => `[${JSON.stringify(/^\d+$/.test(key) ? Number(key) : key)}]`)
    .join('') ?? '';

const formatOrigin = (origin: OriginRef, cwd: string): string => {
  const label =
    origin.kind === 'override'
      ? origin.name
        ? `Override ${origin.name}`
        : 'Override'
      : origin.kind === 'atom'
        ? `atom ${origin.name ?? ''}`.trim()
        : origin.name
          ? `entity ${origin.name}`
          : 'entity';
  const element = origin.path ? ` at ${formatElementPath(origin.path)}` : '';
  const viaNote =
    origin.via && origin.via.length > 0
      ? ` via ${origin.via.join(' -> ')}`
      : '';
  return `${label}, ${formatLocation(origin.location, cwd)}${viaNote}${element}`;
};

const formatUnchangedWinner = (origin: OriginRef, cwd: string): string => {
  const label =
    origin.kind === 'override'
      ? 'Override'
      : origin.kind === 'atom'
        ? `atom ${origin.name ?? ''}`.trim()
        : origin.name
          ? `entity ${origin.name}`
          : 'entity';
  return `${label} at ${formatLocation(origin.location, cwd)}`;
};

const formatValue = (state: CompareValueState): string => {
  if (!state.present) {
    return '(absent)';
  }
  if (state.reference && typeof state.value === 'string') {
    return state.value;
  }
  if (state.referencePaths?.length) {
    const references = new Set(
      state.referencePaths.map(p => JSON.stringify(p))
    );
    const render = (value: unknown, path: string[]): string => {
      if (references.has(JSON.stringify(path))) {
        return String(value);
      }
      if (Array.isArray(value)) {
        return (
          '[' +
          value.map((v, i) => render(v, [...path, String(i)])).join(', ') +
          ']'
        );
      }
      if (value && typeof value === 'object') {
        return (
          '{' +
          Object.entries(value)
            .map(([k, v]) => JSON.stringify(k) + ': ' + render(v, [...path, k]))
            .join(', ') +
          '}'
        );
      }
      return JSON.stringify(value);
    };
    return render(state.value, []);
  }
  return JSON.stringify(state.value);
};

const MAX_INLINE_ENTITIES = 5;

const formatEntityList = (names: readonly string[]): string => {
  if (names.length === 1) {
    return `1 Entity: ${names[0]}`;
  }
  if (names.length <= MAX_INLINE_ENTITIES) {
    return `${names.length} Entities: ${names.join(', ')}`;
  }
  return `${names.length} Entities: ${names.slice(0, MAX_INLINE_ENTITIES).join(', ')}, …`;
};

const formatColumnSpec = (col: DefinitionColumnSpec): string => {
  const parts = [col.type];
  if (!col.optional) {
    parts.push('not null');
  }
  if (col.unique) {
    parts.push('is_unique');
  }
  if (col.default !== null && col.default !== undefined) {
    parts.push(`default ${JSON.stringify(col.default)}`);
  }
  return parts.join(' ');
};

/** Formats a Comparison for human readers, grouping Entity changes by declaration. */
export const formatComparisonText = (
  result: CompareResult,
  cwd: string = process.cwd()
): string => {
  if (
    !result.hasDifferences &&
    !result.provenance.length &&
    !result.catalogue?.length
  ) {
    return `No differences.\n${result.note}\n`;
  }

  const sections: string[] = [];

  if (result.catalogue?.length) {
    const lines = result.catalogue.map(
      d =>
        `  ${d.path.join('.')}  ${formatValue(d.before)} → ${formatValue(d.after)}`
    );
    sections.push(`Component catalogue\n${lines.join('\n')}`);
  }
  if (result.provenance.length) {
    const history = (items: OriginRef[]) =>
      items
        .map(
          o =>
            formatOrigin(o, cwd) +
            (o.assignment ? ' = ' + formatValue(o.assignment) : '')
        )
        .join(' → ');
    const lines = result.provenance.map(d => {
      const path = [d.component, d.property].filter(Boolean).join('.');
      return `  ${d.kind} ${d.name} ${path}  ${history(d.from)} → ${history(d.to)}`;
    });
    sections.push(`Provenance\n${lines.join('\n')}`);
  }

  // Component Definitions
  const defLines: string[] = [];
  for (const def of result.definitions.added) {
    defLines.push(
      `  + def ${def.name}${def.location ? ` (${formatLocation(def.location, cwd)})` : ''}`
    );
  }
  for (const def of result.definitions.removed) {
    defLines.push(
      `  - def ${def.name}${def.location ? ` (${formatLocation(def.location, cwd)})` : ''}`
    );
  }
  for (const def of result.definitions.changed) {
    defLines.push(`  ~ def ${def.name}`);
    for (const col of def.columns) {
      if (col.kind === 'added' && col.after) {
        defLines.push(`      + ${col.name}: ${formatColumnSpec(col.after)}`);
      } else if (col.kind === 'removed' && col.before) {
        defLines.push(`      - ${col.name}: ${formatColumnSpec(col.before)}`);
      } else if (col.before && col.after) {
        defLines.push(
          `      ~ ${col.name}: ${formatColumnSpec(col.before)} → ${formatColumnSpec(col.after)}`
        );
      }
    }
  }
  if (defLines.length > 0) {
    sections.push(`Component Definitions\n${defLines.join('\n')}`);
  }

  // Atoms
  const atomLines: string[] = [];
  for (const atom of result.atoms.added) {
    atomLines.push(
      `  + atom ${atom.name} (${formatLocation(atom.location, cwd)})`
    );
  }
  for (const atom of result.atoms.removed) {
    atomLines.push(
      `  - atom ${atom.name} (${formatLocation(atom.location, cwd)})`
    );
  }
  for (const atom of result.atoms.changed) {
    atomLines.push(`  ~ atom ${atom.name}`);
    for (const change of atom.changes) {
      const target = change.property
        ? `${change.component}.${change.property}`
        : change.component;
      atomLines.push(
        `      ${target}  ${formatValue(change.before)} → ${formatValue(change.after)}`
      );
    }
  }
  for (const lin of result.atoms.lineageChanges) {
    atomLines.push(
      `  lineage atom ${lin.name}: [${lin.from.join(', ')}] → [${lin.to.join(', ')}]`
    );
  }
  if (atomLines.length > 0) {
    sections.push(`Atoms\n${atomLines.join('\n')}`);
  }

  // Named Entities
  const entityLines: string[] = [];
  for (const ren of result.entities.renamed) {
    entityLines.push(
      `  rename ${ren.from} → ${ren.to} (${formatLocation(ren.rightLocation, cwd)}, was ${formatLocation(ren.leftLocation, cwd)})`
    );
  }
  for (const ent of result.entities.added) {
    entityLines.push(
      `  + entity ${ent.name} (${formatLocation(ent.location, cwd)})`
    );
  }
  for (const ent of result.entities.removed) {
    entityLines.push(
      `  - entity ${ent.name} (${formatLocation(ent.location, cwd)})`
    );
  }
  for (const group of result.entities.groups) {
    const target = group.property
      ? `${group.component}.${group.property}`
      : group.component;
    const actionTag =
      group.componentAction === 'added'
        ? ' [component added]'
        : group.componentAction === 'removed'
          ? ' [component removed]'
          : '';
    const originParts: string[] = [];
    if (group.rightOrigin) {
      originParts.push(formatOrigin(group.rightOrigin, cwd));
    }
    if (group.leftOrigin) {
      const sameDecl =
        group.rightOrigin &&
        group.leftOrigin.kind === group.rightOrigin.kind &&
        group.leftOrigin.name === group.rightOrigin.name;
      originParts.push(
        sameDecl
          ? `(was ${formatLocation(group.leftOrigin.location, cwd)})`
          : `(was ${formatOrigin(group.leftOrigin, cwd)})`
      );
    }
    const originText =
      originParts.length > 0 ? `    ${originParts.join(' ')}` : '';
    entityLines.push(
      `${target}${formatElementPath(group.path)}  ${formatValue(group.before)} → ${formatValue(group.after)}${actionTag}${originText}`,
      `  ${formatEntityList(group.entities)}`
    );
    if (group.rightEarlier.length > 0) {
      entityLines.push(
        `  earlier: ${group.rightEarlier.map(e => formatOrigin(e, cwd)).join('; ')}`
      );
    }
    if (group.leftEarlier.length > 0) {
      entityLines.push(
        `  earlier (was): ${group.leftEarlier.map(e => formatOrigin(e, cwd)).join('; ')}`
      );
    }
    for (const u of group.unchanged) {
      entityLines.push(
        `  unchanged: ${u.entity}, ${formatUnchangedWinner(u.winner, cwd)}`
      );
    }
  }
  if (entityLines.length > 0) {
    sections.push(`Entities\n${entityLines.join('\n')}`);
  }

  // Entity Lineage
  if (result.entities.lineageChanges.length > 0) {
    const linLines = result.entities.lineageChanges.map(
      lin =>
        `  entity ${lin.name}: [${lin.from.join(', ')}] → [${lin.to.join(', ')}]`
    );
    sections.push(`Lineage\n${linLines.join('\n')}`);
  }

  // Anonymous Entities
  const anonLines: string[] = [];
  for (const anon of result.anonymous.added) {
    anonLines.push(`  + entity {} (${formatLocation(anon.location, cwd)})`);
  }
  for (const anon of result.anonymous.removed) {
    anonLines.push(`  - entity {} (${formatLocation(anon.location, cwd)})`);
  }
  if (anonLines.length > 0) {
    sections.push(`Anonymous Entities\n${anonLines.join('\n')}`);
  }

  sections.push(`Note: ${result.note}`);
  return `${sections.join('\n\n')}\n`;
};

/** Formats a Comparison as one JSON object listing every Entity in full. */
export const formatComparisonJson = (result: CompareResult): string =>
  `${JSON.stringify(result, null, 2)}\n`;
