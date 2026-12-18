import type { ComponentData } from '../edl/compile';
import type { ComposedEntity, EDLContribution } from '../edl/compose';
import type { EDLDiagnostic } from '../edl/errors';
import { isReference } from '../edl/grammar-types';
import { compareCodePoints } from '../store/query-eval';

type State = { present: false } | { present: true; value: unknown };
export type Comparison = { baseline: State; candidate: State; live: State };
export type Refusal = 'invalid' | 'conflict' | 'restart_required';
export type ReloadDiagnostic = EDLDiagnostic & {
  provenance?: { history: EDLContribution[]; winner: EDLContribution };
  status: Refusal;
  values?: Comparison;
};
export type ReloadChange = Comparison & {
  action: 'apply' | 'preserve' | 'agree';
  path: string[];
};

const state = (value: unknown): State =>
  value === undefined ? { present: false } : { present: true, value };
const compare = (
  baseline: unknown,
  live: unknown,
  candidate: unknown
): Comparison => ({
  baseline: state(baseline),
  candidate: state(candidate),
  live: state(live)
});

// A symbolic ID and the quoted text "$gate" have the same JSON encoding.
export const equal = (a: unknown, b: unknown, live?: Set<number>): boolean => {
  if (a === b) {
    return true;
  }
  if (isReference(a) || isReference(b)) {
    if (isReference(a) && isReference(b)) {
      return a.path === b.path;
    }
    // During the uniqueness check only, a fresh ID could equal a literal
    // number at this position. It can never equal an existing live ID.
    const n = isReference(a) ? b : a;
    return (
      !!live &&
      typeof n === 'number' &&
      Number.isSafeInteger(n) &&
      n > 0 &&
      !live.has(n)
    );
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
  return (
    Object.keys(a).length === Object.keys(b).length &&
    Object.entries(a).every(
      ([k, v]) =>
        Object.hasOwn(b, k) && equal(v, (b as Record<string, unknown>)[k], live)
    )
  );
};

export const issue = (
  status: Refusal,
  kind: string,
  message: string,
  entity?: ComposedEntity,
  path: string[] = [],
  values?: Comparison
): ReloadDiagnostic => {
  const [c, p] = path;
  const provenance =
    c && entity
      ? p
        ? entity.provenance[c]?.[p]
        : entity.componentProvenance[c]
      : undefined;
  const location = provenance?.winner.location ??
    (c ? entity?.componentProvenance[c]?.winner.location : undefined) ??
    entity?.location ?? { column: 1, line: 1, source: '<input>' };
  return {
    ...location,
    kind,
    message,
    name: entity?.name,
    path,
    provenance,
    related: provenance?.history.slice(0, -1).map(h => h.location) ?? [],
    status,
    values
  };
};

export const reconcile = (
  entity: ComposedEntity,
  baseline: ComponentData,
  live: ComponentData,
  candidate: ComponentData,
  errors: ReloadDiagnostic[],
  invalid: ReloadDiagnostic[]
) => {
  const changes: ReloadChange[] = [];
  const merge = (
    path: string[],
    old: unknown,
    current: unknown,
    next: unknown
  ) => {
    // A rejected value is not a removal. Avoid reporting a second, spurious conflict.
    if (
      invalid.some(
        d =>
          d.path?.[0] === path[0] &&
          (path.length === 1 || d.path?.[1] === path[1])
      )
    ) {
      return current;
    }
    if (equal(old, current) && equal(old, next)) {
      return current;
    }
    const values = compare(old, current, next);
    if (equal(current, next)) {
      changes.push({ ...values, action: 'agree', path });
      return current;
    }
    if (equal(old, current)) {
      changes.push({ ...values, action: 'apply', path });
      return next;
    }
    if (equal(old, next)) {
      changes.push({ ...values, action: 'preserve', path });
      return current;
    }
    errors.push(
      issue(
        'conflict',
        path.length === 1 ? 'component_conflict' : 'property_conflict',
        `Play and EDL changed '${path.join('.')}' differently.`,
        entity,
        path,
        values
      )
    );
    return current;
  };
  const components: ComponentData = Object.create(null);
  const keys = (...maps: object[]) =>
    [...new Set(maps.flatMap(m => Object.keys(m)))].sort(compareCodePoints);
  for (const c of keys(baseline, live, candidate)) {
    const old = baseline[c],
      current = live[c],
      next = candidate[c];
    if (old && current && next) {
      components[c] = Object.fromEntries(
        keys(old, current, next).map(p => [
          p,
          merge([c, p], old[p], current[p], next[p])
        ])
      );
    } else {
      const result = merge([c], old, current, next);
      if (result !== undefined) {
        components[c] = result as Record<string, unknown>;
      }
    }
  }
  return { changes, components };
};
