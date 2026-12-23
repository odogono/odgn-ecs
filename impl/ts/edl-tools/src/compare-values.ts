import { dirname, isAbsolute, relative, resolve } from 'node:path';

import {
  isReference,
  type ComposedEntity,
  type EDLComposition
} from '@odgn/ecs/edl';
import { compareCodePoints, walk } from '@odgn/ecs/internal/edl';
import { toJSON, type Component } from '@odgn/ecs/store';

export type CompareValueState =
  | { present: false }
  | {
      present: true;
      reference?: true;
      referencePaths?: string[][];
      value: unknown;
    };

export type Renames = ReadonlyMap<string, string>;

// Compare symbolic identity without rewriting the author's spelling in output.
export const referenceKey = (path: string, renames?: Renames) => {
  const [name, ...rest] = path.slice(1).split('.');
  return '$' + [renames?.get(name!) ?? name, ...rest].join('.');
};

export const canonicalKey = (value: unknown, renames?: Renames): string => {
  if (isReference(value)) {
    return `ref:${JSON.stringify(referenceKey(value.path, renames))}`;
  }
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value) ?? 'absent';
  }
  if (Array.isArray(value)) {
    return `[${value.map(v => canonicalKey(v, renames)).join(',')}]`;
  }
  const data = value as Record<string, unknown>;
  const entries = Object.keys(data)
    .sort(compareCodePoints)
    .map(k => `${JSON.stringify(k)}:${canonicalKey(data[k], renames)}`);
  return `{${entries.join(',')}}`;
};

// Path metadata keeps a Reference distinct from both a string and an arbitrary
// authored object. Array indices are decimal strings, as in EDL paths.
export const referencePaths = (value: unknown) => {
  const paths: string[][] = [];
  walk(value, (ref, path) => {
    paths.push(path);
    return ref;
  });
  return paths.length ? { referencePaths: paths } : {};
};

export const projectPath = (source: string, dir?: string) =>
  dir && isAbsolute(source) ? relative(dir, source) : source;

export const projectComposition = (
  composition: EDLComposition,
  dir = composition.path && dirname(composition.path)
) => {
  // Includes already anchor script.src. Entry-point declarations still carry
  // relative paths, including when inherited from an Atom or an Override.
  const normalise = <T extends ComposedEntity>(entity: T): T => {
    const script = entity.components.script;
    const src = script?.src;
    if (!script || typeof src !== 'string' || !src || !dir) {
      return entity;
    }
    const source =
      entity.provenance.script?.src?.winner.location.source ??
      entity.location.source;
    const anchored = resolve(dirname(source), src);
    return {
      ...entity,
      components: {
        ...entity.components,
        script: { ...script, src: projectPath(anchored, dir) }
      }
    };
  };
  return {
    atoms: composition.atoms.map(normalise),
    dir,
    entities: composition.entities.map(normalise)
  };
};

export type ValueDelta = {
  after: CompareValueState;
  before: CompareValueState;
  path: string[];
};

const collection = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !isReference(value);

export const valueDeltas = (
  before: CompareValueState,
  after: CompareValueState,
  renames?: Renames,
  path: string[] = []
): ValueDelta[] => {
  const a = before.present ? before.value : undefined;
  const b = after.present ? after.value : undefined;
  if (collection(a) && collection(b) && Array.isArray(a) === Array.isArray(b)) {
    const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])].sort(
      Array.isArray(a) ? (x, y) => Number(x) - Number(y) : compareCodePoints
    );
    return keys.flatMap(key =>
      valueDeltas(
        Object.hasOwn(a, key)
          ? { present: true, value: a[key] }
          : { present: false },
        Object.hasOwn(b, key)
          ? { present: true, value: b[key] }
          : { present: false },
        renames,
        [...path, key]
      )
    );
  }
  if (
    before.present === after.present &&
    canonicalKey(a, renames) === canonicalKey(b)
  ) {
    return [];
  }
  return [{ after, before, path }];
};

// Key Components and columns by name so inserting one doesn't shift every
// subsequent comparison. Column order is separately observable in the Store.
const catalogueValues = (components: readonly Component[]) =>
  Object.fromEntries(
    components.map(component => {
      const { columns, ...flags } = JSON.parse(toJSON(component)) as {
        columns: { name: string }[];
      };
      return [
        component.name,
        {
          ...flags,
          columnOrder: columns.map(c => c.name),
          columns: Object.fromEntries(
            columns.map(({ name, ...options }) => [name, options])
          )
        }
      ];
    })
  );

export const compareCatalogues = (
  left: readonly Component[],
  right: readonly Component[]
) =>
  valueDeltas(
    { present: true, value: catalogueValues(left) },
    { present: true, value: catalogueValues(right) }
  );
