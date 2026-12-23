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

import { displayPath } from './paths';

export const COMPARE_OUTPUT_VERSION = 1;

export const PREFLIGHT_NOTE =
  'Comparison covers EDL sources only; detecting conflicts with play requires Preflight against the live World.';

export type CompareValueState =
  { present: false } | { present: true; reference?: true; value: unknown };

export type OriginRef = {
  kind: EDLContribution['kind'];
  location: EDLLocation;
  name?: string;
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

export type PropertyChange = {
  after: CompareValueState;
  before: CompareValueState;
  component: string;
  componentAction?: 'added' | 'removed';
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
};

export type AnonymousSnapshot = {
  components: ComponentData;
  extends: string[];
  location: EDLLocation;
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
  property?: string;
  rightEarlier: OriginRef[];
  rightOrigin?: OriginRef;
  unchanged: UnchangedOverride[];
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
  right: string;
  version: number;
};

// -- Structural value comparison & canonical keys -----------------------------

const valuesEqual = (a: unknown, b: unknown): boolean => {
  if (a === b) {
    return true;
  }
  if (isReference(a) || isReference(b)) {
    return isReference(a) && isReference(b) && a.path === b.path;
  }
  if (
    !a ||
    !b ||
    typeof a !== 'object' ||
    typeof b !== 'object' ||
    Array.isArray(a) !== Array.isArray(b)
  ) {
    return false;
  }
  if (Array.isArray(a) && Array.isArray(b)) {
    return (
      a.length === b.length && a.every((item, i) => valuesEqual(item, b[i]))
    );
  }
  const aKeys = Object.keys(a);
  const bKeys = Object.keys(b);
  return (
    aKeys.length === bKeys.length &&
    aKeys.every(
      k =>
        Object.hasOwn(b, k) &&
        valuesEqual(
          (a as Record<string, unknown>)[k],
          (b as Record<string, unknown>)[k]
        )
    )
  );
};

const canonicalKey = (value: unknown): string => {
  if (isReference(value)) {
    return `ref:${JSON.stringify(value.path)}`;
  }
  if (value === null || value === undefined) {
    return 'null';
  }
  if (typeof value === 'number') {
    return value === 0 ? '0' : JSON.stringify(value);
  }
  if (typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(canonicalKey).join(',')}]`;
  }
  const data = value as Record<string, unknown>;
  const entries = Object.keys(data)
    .sort(compareCodePoints)
    .map(k => `${JSON.stringify(k)}:${canonicalKey(data[k])}`);
  return `{${entries.join(',')}}`;
};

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
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort(compareCodePoints)) {
      out[key] = cloneValue((value as Record<string, unknown>)[key]);
    }
    return out;
  }
  return value === 0 ? 0 : value;
};

const cloneComponents = (components: ComponentData): ComponentData => {
  const out: ComponentData = {};
  for (const comp of Object.keys(components).sort(compareCodePoints)) {
    const fields = components[comp]!;
    const copied: Record<string, unknown> = {};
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

/**
 * Traces the supplying declaration of `contribution`. If `contribution.value`
 * is a path Reference (`$entity.comp.prop...`), follows it through the target
 * Entity's Provenance until reaching the declaration that supplied the value.
 */
const traceSupplier = (
  contribution: EDLContribution,
  namedEntities: ReadonlyMap<string, ComposedEntity>
): OriginRef => {
  let current = contribution;
  const via: string[] = [];
  const seen = new Set<string>();

  while (isReference(current.value)) {
    const refPath = current.value.path;
    const parts = refPath.slice(1).split('.');
    // A bare `$entity` Reference refers to the entity ID itself, not another property's value.
    if (parts.length < 3) {
      break;
    }
    if (seen.has(refPath)) {
      break;
    }
    seen.add(refPath);
    const [targetName, comp, prop] = parts;
    const target = targetName ? namedEntities.get(targetName) : undefined;
    const targetEntry =
      comp && prop ? target?.provenance[comp]?.[prop] : undefined;
    if (!targetEntry) {
      break;
    }
    via.push(refPath);
    current = targetEntry.winner;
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
          !valuesEqual(lc.default, rc.default))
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

const compareEntityComponents = (
  left: ComposedEntity,
  right: ComposedEntity,
  leftEntities: ReadonlyMap<string, ComposedEntity>,
  rightEntities: ReadonlyMap<string, ComposedEntity>
): PropertyChange[] => {
  const changes: PropertyChange[] = [];
  const compNames = [
    ...new Set([
      ...Object.keys(left.components),
      ...Object.keys(right.components)
    ])
  ].sort(compareCodePoints);

  for (const comp of compNames) {
    const lFields = left.components[comp];
    const rFields = right.components[comp];
    const lCompProv = left.componentProvenance[comp];
    const rCompProv = right.componentProvenance[comp];

    if (!lFields && rFields) {
      const propNames = Object.keys(rFields).sort(compareCodePoints);
      if (propNames.length === 0) {
        changes.push({
          after: { present: true, value: {} },
          before: { present: false },
          component: comp,
          componentAction: 'added',
          leftEarlier: [],
          rightEarlier: rCompProv
            ? rCompProv.history.slice(0, -1).map(h => toOrigin(h))
            : [],
          rightOrigin: rCompProv ? toOrigin(rCompProv.winner) : undefined
        });
      } else {
        for (const prop of propNames) {
          const rPropProv = right.provenance[comp]?.[prop];
          changes.push({
            after: { present: true, value: rFields[prop] },
            before: { present: false },
            component: comp,
            componentAction: 'added',
            leftEarlier: [],
            property: prop,
            rightEarlier: rPropProv
              ? rPropProv.history.slice(0, -1).map(h => toOrigin(h))
              : [],
            rightOrigin: rPropProv
              ? traceSupplier(rPropProv.winner, rightEntities)
              : undefined
          });
        }
      }
      continue;
    }

    if (lFields && !rFields) {
      const propNames = Object.keys(lFields).sort(compareCodePoints);
      if (propNames.length === 0) {
        changes.push({
          after: { present: false },
          before: { present: true, value: {} },
          component: comp,
          componentAction: 'removed',
          leftEarlier: lCompProv
            ? lCompProv.history.slice(0, -1).map(h => toOrigin(h))
            : [],
          leftOrigin: lCompProv ? toOrigin(lCompProv.winner) : undefined,
          rightEarlier: []
        });
      } else {
        for (const prop of propNames) {
          const lPropProv = left.provenance[comp]?.[prop];
          changes.push({
            after: { present: false },
            before: { present: true, value: lFields[prop] },
            component: comp,
            componentAction: 'removed',
            leftEarlier: lPropProv
              ? lPropProv.history.slice(0, -1).map(h => toOrigin(h))
              : [],
            leftOrigin: lPropProv
              ? traceSupplier(lPropProv.winner, leftEntities)
              : undefined,
            property: prop,
            rightEarlier: []
          });
        }
      }
      continue;
    }

    if (!lFields || !rFields) {
      continue;
    }

    const propNames = [
      ...new Set([...Object.keys(lFields), ...Object.keys(rFields)])
    ].sort(compareCodePoints);
    for (const prop of propNames) {
      const lPresent = Object.hasOwn(lFields, prop);
      const rPresent = Object.hasOwn(rFields, prop);
      if (lPresent && rPresent && valuesEqual(lFields[prop], rFields[prop])) {
        continue;
      }
      const lPropProv = left.provenance[comp]?.[prop];
      const rPropProv = right.provenance[comp]?.[prop];
      changes.push({
        after: rPresent
          ? { present: true, value: rFields[prop] }
          : { present: false },
        before: lPresent
          ? { present: true, value: lFields[prop] }
          : { present: false },
        component: comp,
        leftEarlier: lPropProv
          ? lPropProv.history.slice(0, -1).map(h => toOrigin(h))
          : [],
        leftOrigin: lPropProv
          ? traceSupplier(lPropProv.winner, leftEntities)
          : undefined,
        property: prop,
        rightEarlier: rPropProv
          ? rPropProv.history.slice(0, -1).map(h => toOrigin(h))
          : [],
        rightOrigin: rPropProv
          ? traceSupplier(rPropProv.winner, rightEntities)
          : undefined
      });
    }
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
    property?: string;
    rightEarlier: Map<string, OriginRef>;
    rightOrigin?: OriginRef;
  };

  const groups = new Map<string, GroupEntry>();
  const changedByEntityProp = new Set<string>();

  for (const ec of entityChanges) {
    for (const change of ec.changes) {
      const propKey = `${ec.name}\0${change.component}\0${change.property ?? ''}`;
      changedByEntityProp.add(propKey);
      const groupKey = [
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
  return { present: true, value: cloneValue(state.value) };
};

const serialisePropertyChange = (change: PropertyChange): PropertyChange => ({
  ...change,
  after: serialiseValueState(change.after),
  before: serialiseValueState(change.before)
});

// -- Anonymous Entities (multiset comparison, ignoring order & locations) -----

const anonymousFingerprint = (entity: ComposedEntity): string =>
  JSON.stringify({
    components: canonicalKey(entity.components),
    extends: entity.extends
  });

const compareAnonymous = (
  left: readonly ComposedEntity[],
  right: readonly ComposedEntity[]
): CompareResult['anonymous'] => {
  const leftBuckets = new Map<string, ComposedEntity[]>();
  for (const entity of left) {
    const key = anonymousFingerprint(entity);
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
      added.push({
        components: cloneComponents(entity.components),
        extends: [...entity.extends],
        location: entity.location
      });
    }
  }

  const removed: AnonymousSnapshot[] = [];
  for (const entity of left) {
    const key = anonymousFingerprint(entity);
    const bucket = leftBuckets.get(key);
    if (bucket && bucket.length > 0 && bucket[0] === entity) {
      bucket.shift();
      removed.push({
        components: cloneComponents(entity.components),
        extends: [...entity.extends],
        location: entity.location
      });
    }
  }

  return { added, removed };
};

// -- Atoms comparison ---------------------------------------------------------

const compareAtoms = (
  leftAtoms: readonly (ComposedEntity & { name: string })[],
  rightAtoms: readonly (ComposedEntity & { name: string })[],
  leftEntities: ReadonlyMap<string, ComposedEntity>,
  rightEntities: ReadonlyMap<string, ComposedEntity>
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
      added.push({
        components: cloneComponents(r.components),
        extends: [...r.extends],
        location: r.location,
        name
      });
      continue;
    }
    if (l && !r) {
      removed.push({
        components: cloneComponents(l.components),
        extends: [...l.extends],
        location: l.location,
        name
      });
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
    const changes = compareEntityComponents(l, r, leftEntities, rightEntities);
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
  labels: { left?: string; right?: string } = {}
): CompareResult => {
  const leftNamed = new Map<string, ComposedEntity & { name: string }>();
  const leftAnonymous: ComposedEntity[] = [];
  for (const entity of left.entities) {
    if (entity.name) {
      leftNamed.set(entity.name, entity as ComposedEntity & { name: string });
    } else {
      leftAnonymous.push(entity);
    }
  }

  const rightNamed = new Map<string, ComposedEntity & { name: string }>();
  const rightAnonymous: ComposedEntity[] = [];
  for (const entity of right.entities) {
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
      addedEntities.push({
        components: cloneComponents(r.components),
        extends: [...r.extends],
        location: r.location,
        name
      });
    }
  }

  const removedEntities: EntitySnapshot[] = [];
  for (const name of [...leftNamed.keys()].sort(compareCodePoints)) {
    if (!matchedLeft.has(name)) {
      const l = leftNamed.get(name)!;
      removedEntities.push({
        components: cloneComponents(l.components),
        extends: [...l.extends],
        location: l.location,
        name
      });
    }
  }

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
    const changes = compareEntityComponents(l, r, leftNamed, rightNamed);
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
  const atoms = compareAtoms(left.atoms, right.atoms, leftNamed, rightNamed);
  const anonymous = compareAnonymous(leftAnonymous, rightAnonymous);

  const hasDifferences =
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
    left: labels.left ?? left.path ?? '<left>',
    note: PREFLIGHT_NOTE,
    right: labels.right ?? right.path ?? '<right>',
    version: COMPARE_OUTPUT_VERSION
  };
};

export type CompareSideInput = {
  path?: string;
  readFile?: (file: string) => string;
  roots?: Readonly<Record<string, string>>;
  text?: string;
};

const defaultReadFile = (file: string) => readFileSync(file, 'utf8');

/** Composes two EDL entry points and compares their effective values. */
export const compareEntries = (
  left: CompareSideInput,
  right: CompareSideInput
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
    left: leftPath ?? '<left>',
    right: rightPath ?? '<right>'
  });
};

// -- Human & JSON formatting --------------------------------------------------

const formatLocation = (loc: EDLLocation, cwd: string): string =>
  `${displayPath(loc.source, cwd)}:${loc.line}:${loc.column}`;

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
  const viaNote =
    origin.via && origin.via.length > 0
      ? ` via ${origin.via.join(' -> ')}`
      : '';
  return `${label}, ${formatLocation(origin.location, cwd)}${viaNote}`;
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
  if (!result.hasDifferences) {
    return `No differences.\n${result.note}\n`;
  }

  const sections: string[] = [];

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
      `${target}  ${formatValue(group.before)} → ${formatValue(group.after)}${actionTag}${originText}`,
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
