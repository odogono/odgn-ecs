import { hashEDL, type ComponentData, type EDLNode } from './compile';
import {
  EDLCircularReferenceError,
  EDLError,
  EDLExecutionError,
  EDLInvalidExtendError
} from './errors';
import type { EDLComponentDef, EDLLocation } from './grammar-types';
import { readEDL, type ReadOptions } from './includes';
import { resolvePaths } from './references';

export type EDLContribution = {
  kind: 'atom' | 'entity' | 'override';
  location: EDLLocation;
  name?: string;
  value: unknown;
};
type History = { history: EDLContribution[]; winner: EDLContribution };
type Provenance = Record<string, Record<string, History>>;
export type ComposedEntity = {
  componentProvenance: Record<string, History>;
  components: ComponentData;
  extends: string[];
  location: EDLLocation;
  name?: string;
  own: ComponentData;
  provenance: Provenance;
  was?: string;
};
export type EDLComposition = {
  readonly atoms: readonly (ComposedEntity & { name: string })[];
  readonly definitions: readonly EDLComponentDef[];
  readonly entities: readonly ComposedEntity[];
  readonly hash: string;
  readonly path?: string;
};

export const freeze = <T>(value: T): T => {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) {
      freeze(child);
    }
  }
  return value;
};

export const checkDiagnostics = (errors: EDLError[]) => {
  if (!errors.length) {
    return;
  }
  const ordered = errors.sort((a, b) => {
    const x = a.diagnostics[0]!,
      y = b.diagnostics[0]!;
    return (
      (x.source < y.source ? -1 : x.source > y.source ? 1 : 0) ||
      x.line - y.line ||
      x.column - y.column ||
      (x.kind < y.kind ? -1 : x.kind > y.kind ? 1 : 0)
    );
  });
  const seen = new Set<string>();
  throw new EDLExecutionError(
    ordered.filter(error => {
      const { column, kind, line, source } = error.diagnostics[0]!;
      const key = JSON.stringify([source, line, column, kind]);
      if (seen.has(key)) {
        return false;
      }
      seen.add(key);
      return true;
    })
  );
};

type Layer = Pick<
  ComposedEntity,
  'components' | 'provenance' | 'componentProvenance'
>;
const layer = (): Layer => ({
  componentProvenance: Object.create(null),
  components: Object.create(null),
  provenance: Object.create(null)
});

// Keep source assignments separate from effective values (e.g. anchored Script paths).
const contribution = (node: EDLNode, errors: EDLError[]): Layer => {
  const result = layer();
  const kind = node.type as EDLContribution['kind'];
  for (const block of node.meta!.blocks) {
    const c = block.name;
    const previous = result.componentProvenance[c]?.winner.location;
    if (previous) {
      errors.push(
        new EDLError(`Repeated Component '${c}'`).at(
          'duplicate_component',
          block.location,
          node.id,
          [c],
          [previous]
        )
      );
    }
    const blockOrigin = {
      kind,
      location: block.location,
      name: node.id,
      value: Object.fromEntries(block.properties.map(p => [p.name, p.value]))
    };
    result.componentProvenance[c] = {
      history: [blockOrigin],
      winner: blockOrigin
    };
    const props: Record<string, History> = Object.create(null);
    for (const { location, name: p, value } of block.properties) {
      if (props[p]) {
        errors.push(
          new EDLError(`Repeated property '${c}.${p}'`).at(
            'duplicate_property',
            location,
            node.id,
            [c, p],
            [props[p].winner.location]
          )
        );
      }
      const winner = {
        kind,
        location,
        name: node.id,
        value
      };
      props[p] = { history: [winner], winner };
    }
    result.provenance[c] = props;
    result.components[c] = node.components![c]!;
  }
  return result;
};

const appendHistory = (prev: History | undefined, entry: History): History =>
  prev
    ? { history: [...prev.history, ...entry.history], winner: entry.winner }
    : entry;

const merge = (target: Layer, from: Layer, errors?: EDLError[]) => {
  for (const [c, props] of Object.entries(from.provenance)) {
    target.componentProvenance[c] = appendHistory(
      target.componentProvenance[c],
      from.componentProvenance[c]!
    );
    const dest = (target.provenance[c] ??= Object.create(null));
    target.components[c] = { ...target.components[c], ...from.components[c] };
    for (const [p, entry] of Object.entries(props)) {
      const prev = dest[p];
      if (
        errors &&
        prev?.winner.kind === 'override' &&
        entry.winner.kind === 'override'
      ) {
        errors.push(
          new EDLError(
            `Conflicting Overrides of '${entry.winner.name}.${c}.${p}'`
          ).at(
            'override_conflict',
            entry.winner.location,
            entry.winner.name,
            [c, p],
            [prev.winner.location]
          )
        );
      }
      dest[p] = appendHistory(prev, entry);
    }
  }
};

/** Resolve a source snapshot without opening a World. Bare References stay symbolic. */
export const composeEDL = (
  text: string,
  options: ReadOptions = {}
): EDLComposition => {
  const { nodes, source } = readEDL(text, options);
  const definitions = nodes.filter(
    (n): n is EDLComponentDef => n.type === 'component'
  );
  const declarations = nodes.filter(
    n => n.type === 'entity' || n.type === 'atom'
  );
  const errors: EDLError[] = [];
  const seenDefs = new Map<string, EDLComponentDef>();
  for (const def of definitions) {
    const prior = seenDefs.get(def.id);
    if (prior) {
      errors.push(
        new EDLError(
          `Component Definition '${def.id}' is defined more than once`
        ).at('duplicate_definition', def.location!, def.id, undefined, [
          prior.location!
        ])
      );
    } else {
      seenDefs.set(def.id, def);
    }
  }
  const named = new Map<string, EDLNode>();
  const renames = new Map<string, EDLNode>();
  const layers = new Map<EDLNode, Layer>();
  const edits = new Map<string, Layer[]>();
  for (const n of nodes) {
    if (!n.meta) {
      continue;
    }
    layers.set(n, contribution(n, errors));
    if (n.was) {
      renames.set(n.was, n);
    }
    if (n.id === undefined) {
      continue;
    }
    if (!n.id) {
      errors.push(
        new EDLError('An explicit name cannot be empty').at(
          'empty_name',
          n.meta.location,
          n.id
        )
      );
      continue;
    }
    if (n.type === 'override') {
      continue;
    }
    const prior = named.get(n.id);
    if (prior) {
      errors.push(
        new EDLError(`'${n.id}' is defined more than once`).at(
          'duplicate_name',
          n.meta.location,
          n.id,
          undefined,
          [prior.meta!.location]
        )
      );
    } else {
      named.set(n.id, n);
    }
  }
  for (const n of nodes) {
    if (n.type !== 'override' || !n.id) {
      continue;
    }
    const target = named.get(n.id);
    if (target?.type !== 'entity') {
      const related = target ?? renames.get(n.id);
      errors.push(
        new EDLError(`No Entity declared for Override '${n.id}'`).at(
          'missing_target',
          n.meta!.location,
          n.id,
          undefined,
          related ? [related.meta!.location] : []
        )
      );
      continue;
    }
    const list = edits.get(n.id) ?? [];
    list.push(layers.get(n)!);
    edits.set(n.id, list);
  }
  const done = new Map<EDLNode, ComposedEntity>();
  const active = new Set<EDLNode>();
  const compose = (n: EDLNode): ComposedEntity => {
    const cached = done.get(n);
    if (cached) {
      return cached;
    }
    active.add(n);
    const inherited = layer();
    for (const [i, base] of (n.extends ?? []).entries()) {
      const parent = named.get(base);
      const at = n.meta!.bases[i]!;
      if (!parent) {
        errors.push(
          new EDLError(`Unknown Atom '${base}'`).at('unknown_atom', at, n.id)
        );
      } else if (parent.type !== 'atom') {
        errors.push(
          new EDLInvalidExtendError(n.id ?? '', base).at(
            'invalid_extend',
            at,
            n.id
          )
        );
      } else if (active.has(parent)) {
        errors.push(
          new EDLCircularReferenceError(`extends:${base}`).at(
            'circular',
            at,
            n.id
          )
        );
      } else {
        merge(inherited, compose(parent));
      }
    }
    active.delete(n);
    const own = layer();
    merge(own, layers.get(n)!);
    if (n.type === 'entity' && n.id) {
      for (const edit of edits.get(n.id) ?? []) {
        merge(own, edit, errors);
      }
    }
    merge(inherited, own);
    const result = {
      ...inherited,
      extends: n.extends ?? [],
      location: n.meta!.location,
      name: n.id,
      own: own.components,
      was: n.was
    };
    done.set(n, result);
    return result;
  };
  const atoms = declarations
    .filter(n => n.type === 'atom')
    .map(n => ({ ...compose(n), name: n.id! }));
  const entities = declarations.filter(n => n.type === 'entity').map(compose);
  const resolved = resolvePaths(entities, errors);
  checkDiagnostics(errors);
  return freeze({
    atoms,
    definitions,
    entities: resolved,
    hash: hashEDL(source),
    path: options.path
  });
};

export const prepareEDL = (
  edl: string | EDLComposition,
  options?: ReadOptions
): EDLComposition => (typeof edl === 'string' ? composeEDL(edl, options) : edl);
