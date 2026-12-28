import {
  clockCapability,
  defineObjectKind,
  exportManifest,
  shape,
  type Grant,
  type Shape
} from '@northtalk/ts/lean';
import type {
  ComposedEntity,
  EDLComposition,
  EDLLocation
} from '@odgn/ecs/edl';
import {
  DEFINITION,
  compareCodePoints,
  defineFromEDL,
  dirname,
  isAbsolute,
  normaliseComponent,
  resolve
} from '@odgn/ecs/internal/edl';
import {
  StoreError,
  changes,
  type CatalogueInput,
  type Column,
  type Component
} from '@odgn/ecs/store';

import type { WorldAccess } from './ecs-talk';
import { parseMessages } from './manifest-messages';
import type { EntityNative } from './values';
import {
  ATOM_KIND,
  COST,
  ELEMENT_COST,
  ENTITY_KIND,
  WORLD_ACCESS_VALUES,
  WORLD_READ_OPS,
  defineWorldCapability
} from './world-capability';

export type ManifestOwner =
  { kind: 'atom' | 'entity'; name: string } | { index: number; kind: 'entity' };
export type ScriptManifest = {
  json: string;
  owner: ManifestOwner;
  src: string;
};
export type ManifestDiagnostic = {
  kind:
    | 'invalid_definition'
    | 'missing_definition'
    | 'invalid_message'
    | 'invalid_option'
    | 'invalid_path';
  location?: EDLLocation;
  message: string;
  owner?: ManifestOwner;
};
export type ManifestOptions = {
  components?: Iterable<CatalogueInput>;
  /** NorthTalk Host Manifest message declarations, as decoded JSON. */
  messages?: unknown;
  strict?: boolean;
  worldAccess?: WorldAccess;
};

const columnShape = (column: Column): Shape => {
  let value: Shape;
  switch (column.type) {
    case 'eid':
      return shape.optional({ k: 'object', kind: ENTITY_KIND });
    case 'int':
    case 'float':
      value = shape.number;
      break;
    case 'boolean':
      value = shape.bool;
      break;
    case 'json':
      value = shape.value;
      break;
    case 'array':
      value = shape.listOf(shape.value);
      break;
    default:
      value = shape.text;
  }
  return column.optional ? shape.optional(value) : value;
};

// NorthTalk only reads declarations during export. No runtime binding exists.
const unavailable = (): never => {
  throw new Error('Manifest declarations cannot run');
};

const entityKind = (name: string, components: Component[], strict: boolean) => {
  const props = Object.fromEntries(
    components.map(c => [
      c.name,
      {
        get: unavailable,
        getCost: COST,
        shape: shape.optional(
          shape.map(
            Object.fromEntries(
              c.columns.map(col => [col.name, columnShape(col)])
            )
          )
        )
      }
    ])
  );
  return defineObjectKind<EntityNative>({
    elements: strict
      ? undefined
      : {
          at: unavailable,
          atCost: ELEMENT_COST,
          count: unavailable,
          countCost: ELEMENT_COST,
          find: unavailable,
          findCost: ELEMENT_COST,
          shape: { k: 'object', kind: ENTITY_KIND }
        },
    name,
    parentKinds: [ATOM_KIND],
    props
  });
};

const grants = (
  entity: ReturnType<typeof entityKind>,
  access: WorldAccess
): Record<string, Grant<void>> => {
  const clock = clockCapability({ now: COST }).grant('all', undefined);
  if (access === 'none') {
    return { clock };
  }
  const world = defineWorldCapability(
    entity,
    () => ({ begin: unavailable, commit: unavailable, rollback: unavailable }),
    {
      change: unavailable,
      destroy: unavailable,
      find: unavailable,
      moveTo: unavailable,
      named: unavailable,
      remove: unavailable,
      resolve: unavailable,
      show: unavailable
    }
  );
  return {
    clock,
    world: world.grant(access === 'full' ? 'all' : WORLD_READ_OPS, undefined)
  };
};

const definitions = (
  composition: EDLComposition,
  inputs: Iterable<CatalogueInput>,
  errors: ManifestDiagnostic[]
) => {
  const defs = new Map<string, Component>();
  for (const input of inputs) {
    try {
      const c = normaliseComponent(input);
      if (defs.has(c.name)) {
        throw new StoreError(
          'invalid_component',
          `Duplicate Component '${c.name}'`
        );
      }
      defs.set(c.name, c);
    } catch (error) {
      if (!(error instanceof StoreError)) {
        throw error;
      }
      errors.push({ kind: 'invalid_definition', message: error.message });
    }
  }
  if (!defs.has(DEFINITION.name)) {
    defs.set(DEFINITION.name, DEFINITION);
  }
  for (const def of composition.definitions) {
    try {
      const old = defs.get(def.id);
      const next = normaliseComponent(defineFromEDL(def, old));
      if (old) {
        changes(old, next);
      }
      defs.set(def.id, next);
    } catch (error) {
      if (!(error instanceof StoreError)) {
        throw error;
      }
      errors.push({
        kind: 'invalid_definition',
        location: def.location,
        message: error.message
      });
    }
  }
  return defs;
};

const parts = (path: string) => path.split('/').filter(p => p && p !== '.');
// Work entirely in the Composition's POSIX path space, including in browsers.
const relativeScript = (entry: string, source: string, src: string) => {
  const base = resolve(dirname(entry));
  const target = resolve(dirname(source), src);
  if (isAbsolute(base) !== isAbsolute(target)) {
    return undefined;
  }
  const from = parts(base),
    to = parts(target);
  let i = 0;
  while (i < from.length && from[i] === to[i]) {
    i++;
  }
  if (from[i] === '..') {
    return undefined;
  }
  return [...from.slice(i).map(() => '..'), ...to.slice(i)].join('/') || '.';
};

const scriptBindings = (
  composition: EDLComposition,
  defs: ReadonlyMap<string, Component>,
  diagnostics: ManifestDiagnostic[]
) => {
  const bindings: {
    node: ComposedEntity;
    owner: ManifestOwner;
    src: string;
  }[] = [];
  const visit = (node: ComposedEntity, owner: ManifestOwner) => {
    for (const name of Object.keys(node.own).sort(compareCodePoints)) {
      if (!defs.has(name) || name === DEFINITION.name) {
        diagnostics.push({
          kind: 'missing_definition',
          location: node.componentProvenance[name]!.winner.location,
          message: `Missing or reserved Component '${name}'`,
          owner
        });
      }
    }
    if (!Object.hasOwn(node.own.script ?? {}, 'src')) {
      return;
    }
    const { location, value } = node.provenance.script!.src!.winner;
    if (typeof value !== 'string' || !value) {
      return;
    }
    const src = relativeScript(
      composition.path ?? '<input>',
      location.source,
      value
    );
    if (src === undefined) {
      diagnostics.push({
        kind: 'invalid_path',
        location,
        message: 'Script and entry need a common path base',
        owner
      });
    } else {
      bindings.push({ node, owner, src });
    }
  };
  for (const atom of composition.atoms) {
    visit(atom, { kind: ATOM_KIND, name: atom.name });
  }
  composition.entities.forEach((node, index) =>
    visit(
      node,
      node.name
        ? { kind: ENTITY_KIND, name: node.name }
        : { index, kind: ENTITY_KIND }
    )
  );
  return bindings;
};

/** Generate canonical NorthTalk Host Manifests without Build, file I/O or a Script Group. */
export const generateManifests = (
  composition: EDLComposition,
  options: ManifestOptions = {}
): { diagnostics: ManifestDiagnostic[]; manifests: ScriptManifest[] } => {
  const diagnostics: ManifestDiagnostic[] = [];
  const {
    components = [],
    messages = [],
    strict = false,
    worldAccess = 'full'
  } = options;
  if (typeof strict !== 'boolean' || !WORLD_ACCESS_VALUES.has(worldAccess)) {
    diagnostics.push({
      kind: 'invalid_option',
      message: 'Invalid strict or worldAccess option'
    });
  }
  const declarations = parseMessages(messages, message =>
    diagnostics.push({ kind: 'invalid_message', message })
  );
  const defs = definitions(composition, components, diagnostics);
  const bindings = scriptBindings(composition, defs, diagnostics);
  if (diagnostics.length || !bindings.length) {
    return { diagnostics, manifests: [] };
  }

  const all = [...defs.values()];
  const entity = entityKind(ENTITY_KIND, all, strict);
  const atom = defineObjectKind({
    name: ATOM_KIND,
    parentKinds: [ATOM_KIND],
    props: {}
  });
  const builtins = grants(entity, worldAccess);
  const manifests = bindings.map(({ node, owner, src }) => {
    const receiver = strict
      ? entityKind(
          'receiver',
          all.filter(
            c =>
              Object.hasOwn(node.components, c.name) ||
              (c.name === DEFINITION.name &&
                owner.kind === ENTITY_KIND &&
                'name' in owner)
          ),
          true
        )
      : entity;
    const json = exportManifest({
      grants: builtins,
      kind: 'odgn-ecs',
      messages: declarations.map(m => ({
        ...m,
        receivers: m.receivers.map(k => (k === ATOM_KIND ? atom : receiver))
      })),
      objectKinds: strict ? [atom, entity, receiver] : [atom, entity],
      ownerKind: owner.kind === ATOM_KIND ? atom : receiver,
      version: '1'
    });
    return { json, owner, src };
  });
  return { diagnostics, manifests };
};
