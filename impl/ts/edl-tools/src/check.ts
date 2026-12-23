import { readFileSync } from 'node:fs';
import { resolve as resolvePath } from 'node:path';

import {
  EDLError,
  EDLIncludeError,
  EDLParseError,
  composeEDL,
  isReference,
  type ComposedEntity,
  type EDLComposition,
  type EDLLocation
} from '@odgn/ecs/edl';
import {
  checkComponentDefaults,
  compareCodePoints,
  defineFromEDL,
  dirname,
  isAbsolute,
  parseNodes,
  provenanceFor,
  resolve,
  uniqueKey,
  uniqueValue,
  validateEntitySchema,
  walk,
  type ComponentData,
  type EDLNode,
  type ValidateEntitySchemaOptions
} from '@odgn/ecs/internal/edl';
import {
  StoreError,
  changes,
  defaultValue,
  toJSON,
  type Component
} from '@odgn/ecs/store';

import { findDuplicateMapKeys } from './map-keys';
import { displayPath } from './paths';
import {
  CHECK_OUTPUT_VERSION,
  type CheckDiagnostic,
  type CheckEntryResult,
  type CheckResult,
  type CheckSeverity
} from './types';

const DYNAMIC_DEFAULTS = new Set([
  'current_timestamp',
  'current_time',
  'current_date'
]);

const sortDiagnostics = (diagnostics: CheckDiagnostic[]): CheckDiagnostic[] => {
  const sorted = [...diagnostics].sort(
    (a, b) =>
      compareCodePoints(a.source, b.source) ||
      a.line - b.line ||
      a.column - b.column ||
      compareCodePoints(a.severity, b.severity) ||
      compareCodePoints(a.kind, b.kind) ||
      compareCodePoints(a.name ?? '', b.name ?? '') ||
      compareCodePoints(a.path?.join('.') ?? '', b.path?.join('.') ?? '')
  );
  const seen = new Set<string>();
  return sorted.filter(d => {
    const key = JSON.stringify([
      d.source,
      d.line,
      d.column,
      d.severity,
      d.kind,
      d.name ?? null,
      d.path ?? null,
      d.message,
      d.related,
      d.entry
    ]);
    if (seen.has(key)) {
      return false;
    }
    seen.add(key);
    return true;
  });
};

/** Resolves an EDL `include` target path against `from` and configured roots. */
export const resolveIncludeTarget = (
  include: string,
  from: string | undefined,
  roots: Readonly<Record<string, string>>
): string => {
  const colon = include.indexOf(':');
  // A one-letter prefix is a drive letter, not a named root.
  if (colon > 1) {
    const root = include.slice(0, colon);
    const dir = roots[root];
    if (dir === undefined) {
      throw new EDLIncludeError(
        `include "${include}": no root named '${root}' is configured`,
        { include, root }
      );
    }
    return resolve(dir, include.slice(colon + 1));
  }
  if (isAbsolute(include)) {
    return resolve(include);
  }
  if (from === undefined) {
    throw new EDLIncludeError(
      `include "${include}": a relative include needs the EDL's path`,
      { include }
    );
  }
  return resolve(dirname(from), include);
};

type ReachableFile = {
  path: string;
  text: string;
};

const collectReachableAndParse = (
  entryText: string,
  entryPath: string | undefined,
  roots: Readonly<Record<string, string>>,
  readFile: (file: string) => string
): {
  errors: CheckDiagnostic[];
  files: ReachableFile[];
} => {
  const errors: CheckDiagnostic[] = [];
  const files: ReachableFile[] = [];
  const visited = new Set<string>();

  const visit = (text: string, file: string | undefined) => {
    const source = file ?? '<input>';
    const key = file ? resolve(file) : '<input>';
    if (visited.has(key)) {
      return;
    }
    visited.add(key);
    files.push({ path: source, text });

    let includes: { location: EDLLocation; path: string }[] = [];
    try {
      const nodes: EDLNode[] = parseNodes(text, source);
      includes = nodes
        .filter(n => n.type === 'include')
        .map(n => ({
          location: n.location ?? { column: 1, line: 1, source },
          path: n.path ?? ''
        }));
    } catch (error) {
      if (error instanceof EDLParseError) {
        const diag = error.diagnostics[0];
        errors.push({
          column: diag?.column ?? 1,
          kind: 'syntax',
          line: diag?.line ?? 1,
          message: error.message,
          related: [],
          severity: 'error',
          source: diag?.source ?? source
        });
        return;
      } else {
        throw error;
      }
    }

    for (const inc of includes) {
      let target: string;
      try {
        target = resolveIncludeTarget(inc.path, file, roots);
      } catch (error) {
        if (error instanceof EDLIncludeError) {
          errors.push({
            ...inc.location,
            kind: 'include',
            message: error.message,
            related: [],
            severity: 'error'
          });
          continue;
        }
        throw error;
      }
      if (visited.has(target)) {
        continue;
      }
      let nextText: string;
      try {
        nextText = readFile(target);
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        errors.push({
          ...inc.location,
          kind: 'include',
          message: `include "${inc.path}": cannot read ${target}: ${reason}`,
          related: [],
          severity: 'error'
        });
        continue;
      }
      visit(nextText, target);
    }
  };

  visit(entryText, entryPath);
  return { errors, files };
};

const read = (file: string) => readFileSync(file, 'utf8');

/** Index each project once, using exactly the same include traversal as checkEntry. */
export const indexProject = (
  entries: readonly string[],
  roots: Record<string, string>
) => {
  const byFile = new Map<string, Set<string>>();
  const incomplete = new Set<string>();
  for (const entry of entries) {
    let text: string;
    try {
      text = read(entry);
    } catch {
      incomplete.add(entry);
      continue;
    }
    const { errors, files } = collectReachableAndParse(
      text,
      entry,
      roots,
      read
    );
    if (errors.length) {
      incomplete.add(entry);
    }
    for (const file of files) {
      const path = resolvePath(file.path);
      const consumers = byFile.get(path) ?? new Set<string>();
      consumers.add(entry);
      byFile.set(path, consumers);
    }
  }
  return { byFile, incomplete };
};

const checkRenames = (
  composition: EDLComposition,
  diagnostics: CheckDiagnostic[]
) => {
  const edlNames = new Set(
    composition.entities.filter(e => e.name).map(e => e.name!)
  );
  for (const entity of composition.entities) {
    if (entity.name && entity.was !== undefined && edlNames.has(entity.was)) {
      diagnostics.push({
        ...entity.location,
        kind: 'invalid_rename',
        message: `'${entity.name}' was '${entity.was}', but the EDL still defines '${entity.was}'.`,
        name: entity.name,
        related: [],
        severity: 'error'
      });
    }
  }
};

type PendingBadDefault = {
  colName: string;
  component: string;
  location: EDLLocation;
  message: string;
};

const applyDefinitions = (
  composition: EDLComposition,
  catalogue: readonly Component[] | undefined,
  entryLabel: string,
  diagnostics: CheckDiagnostic[]
): {
  defs: Map<string, Component>;
  pendingBadDefaults: PendingBadDefault[];
} => {
  const defs = new Map<string, Component>(
    (catalogue ?? []).map(c => [c.name, c])
  );
  const pendingBadDefaults: PendingBadDefault[] = [];

  for (const def of composition.definitions) {
    const loc: EDLLocation = def.location ?? {
      column: 1,
      line: 1,
      source: entryLabel
    };
    const old = defs.get(def.id);
    let next: Component;
    try {
      next = defineFromEDL(def, old, { checkDefaults: false });
    } catch (error) {
      if (!(error instanceof StoreError)) {
        throw error;
      }
      diagnostics.push({
        ...loc,
        kind:
          error.code === 'reserved_column'
            ? 'reserved_column'
            : 'invalid_definition',
        message: error.message,
        path: [def.id],
        related: [],
        severity: 'error'
      });
      continue;
    }

    if (!old) {
      defs.set(def.id, next);
      for (const { col, error } of checkComponentDefaults(next)) {
        pendingBadDefaults.push({
          colName: col.name,
          component: def.id,
          location: loc,
          message: error.message
        });
      }
      continue;
    }

    let steps;
    try {
      steps = changes(old, next);
    } catch (error) {
      if (!(error instanceof StoreError)) {
        throw error;
      }
      diagnostics.push({
        ...loc,
        kind: error.code,
        message: error.message,
        path: [def.id],
        related: [],
        severity: 'error'
      });
      continue;
    }

    let fillError = false;
    const checkedFillCols = new Set<string>();
    for (const step of steps) {
      if (step.kind === 'add' || step.kind === 'fill') {
        checkedFillCols.add(step.col.name);
        try {
          defaultValue(next, step.col);
        } catch (error) {
          if (!(error instanceof StoreError)) {
            throw error;
          }
          fillError = true;
          diagnostics.push({
            ...loc,
            kind: error.code,
            message: error.message,
            path: [def.id, step.col.name],
            related: [],
            severity: 'error'
          });
        }
      }
    }
    if (fillError) {
      continue;
    }

    defs.set(def.id, next);
    if (toJSON(old) !== toJSON(next)) {
      diagnostics.push({
        ...loc,
        kind: 'compatible_schema_change',
        message: `Component '${def.id}' redefines the catalogue definition compatibly.`,
        path: [def.id],
        related: [],
        severity: 'warning'
      });
    }
    for (const { col, error } of checkComponentDefaults(next)) {
      if (!checkedFillCols.has(col.name)) {
        pendingBadDefaults.push({
          colName: col.name,
          component: def.id,
          location: loc,
          message: error.message
        });
      }
    }
  }

  return { defs, pendingBadDefaults };
};

const bindSymbolicIds = (raw: unknown, ids: ReadonlyMap<string, number>) =>
  walk(raw, ref => ids.get(ref.path.slice(1)) ?? ref);

const recordSkippedComponent =
  (skipped: Map<string, EDLLocation>) =>
  (comp: string, entity: ComposedEntity) => {
    if (!skipped.has(comp)) {
      skipped.set(comp, provenanceFor(entity, [comp]).location);
    }
  };

const makeEidHandler = ({
  entityCount,
  onDiagnostic,
  outOfRangeSeverity,
  ownerLabel
}: {
  entityCount: number;
  onDiagnostic: (diag: CheckDiagnostic) => void;
  outOfRangeSeverity: CheckSeverity;
  ownerLabel?: string;
}): NonNullable<ValidateEntitySchemaOptions['onEidValue']> => {
  const scope = ownerLabel ? `${ownerLabel} (` : "'";
  const close = ownerLabel ? ')' : "'";
  return ({ component, entity, path, present, raw, value }) => {
    const outOfRange = value < 1 || value > entityCount;
    if (!outOfRange && (!present || isReference(raw))) {
      return;
    }
    if (ownerLabel && (!present || isReference(raw))) {
      return;
    }
    const { location, related } = provenanceFor(entity, path);
    const prop = `${component}.${path[1]}`;
    onDiagnostic({
      ...location,
      kind: outOfRange ? 'unknown_reference' : 'raw_eid_reference',
      message: outOfRange
        ? `Entity ID ${value} in ${scope}${prop}${close} does not exist in this Build.`
        : `Raw entity ID ${value} in ${scope}${prop}${close} depends on allocation order; use a $name Reference instead.`,
      name: entity.name,
      path,
      related,
      severity: outOfRange ? outOfRangeSeverity : 'warning'
    });
  };
};

const checkEntities = ({
  composition,
  defs,
  diagnostics,
  hasCatalogue,
  ids,
  skippedComponents
}: {
  composition: EDLComposition;
  defs: ReadonlyMap<string, Component>;
  diagnostics: CheckDiagnostic[];
  hasCatalogue: boolean;
  ids: ReadonlyMap<string, number>;
  skippedComponents: Map<string, EDLLocation>;
}) => {
  const triggeredBadDefaults = new Set<string>();
  const materialised: { data: ComponentData; entity: ComposedEntity }[] = [];
  const onEidValue = makeEidHandler({
    entityCount: composition.entities.length,
    onDiagnostic: diag => diagnostics.push(diag),
    outOfRangeSeverity: 'error'
  });
  const onUnknownComponent = recordSkippedComponent(skippedComponents);

  for (const entity of composition.entities) {
    const data = validateEntitySchema(entity, defs, {
      allowUnknownComponents: !hasCatalogue,
      onEidValue,
      onIssue: found => {
        if (
          found.kind === 'invalid_value' &&
          found.path.length === 2 &&
          !Object.hasOwn(
            found.entity.components[found.path[0]!] ?? {},
            found.path[1]!
          )
        ) {
          triggeredBadDefaults.add(`${found.path[0]}.${found.path[1]}`);
        }
        diagnostics.push({
          ...found.location,
          kind: found.kind,
          message: found.message,
          name: found.entity.name,
          path: found.path,
          related: found.related,
          severity: 'error'
        });
      },
      onUnknownComponent,
      resolveProperty: ({ present, raw }) => ({
        value: present ? bindSymbolicIds(raw, ids) : undefined
      })
    });
    materialised.push({ data, entity });
  }

  return { materialised, triggeredBadDefaults };
};

// Compare the shape and calendar value without consulting the system clock.
const possibleClockValue = (value: unknown, token: string, fold: boolean) => {
  if (typeof value !== 'string') {
    return false;
  }
  const text = fold ? value.replaceAll(/[tz]/g, c => c.toUpperCase()) : value;
  const iso =
    token === 'current_date'
      ? text + 'T00:00:00.000Z'
      : token === 'current_time'
        ? '2000-01-01T' + text + 'Z'
        : text;
  const date = new Date(iso);
  return Number.isFinite(date.getTime()) && date.toISOString() === iso;
};

const checkUniqueness = (
  defs: ReadonlyMap<string, Component>,
  materialised: readonly { data: ComponentData; entity: ComposedEntity }[],
  diagnostics: CheckDiagnostic[]
) => {
  for (const [name, def] of defs) {
    for (const col of def.columns) {
      if (!col.unique) {
        continue;
      }
      const path = [name, col.name];
      let dynamic: ComposedEntity | undefined;
      let explicit: ComposedEntity | undefined;
      const token =
        typeof col.default === 'string' && DYNAMIC_DEFAULTS.has(col.default)
          ? col.default
          : undefined;
      const seenValues = new Map<string, ComposedEntity>();
      for (const { data, entity } of materialised) {
        const compData = data[name];
        if (!compData) {
          continue;
        }
        const raw = compData[col.name];
        if (token) {
          const omitted = !Object.hasOwn(
            entity.components[name] ?? {},
            col.name
          );
          if (omitted || possibleClockValue(raw, token, col.caseInsensitive)) {
            const other = omitted ? (dynamic ?? explicit) : dynamic;
            if (other) {
              const { location, related } = provenanceFor(entity, path);
              diagnostics.push({
                ...location,
                kind: 'clock_dependent_unique',
                message: `The ${token} default for '${name}.${col.name}' may duplicate another value at Build time.`,
                name: entity.name,
                path,
                related: [...related, provenanceFor(other, path).location],
                severity: 'warning'
              });
            }
            if (omitted) {
              dynamic ??= entity;
              continue;
            }
            explicit ??= entity;
          }
        }
        if (raw == null) {
          continue;
        }
        const key = uniqueKey(uniqueValue(raw, col));
        const other = seenValues.get(key);
        if (other) {
          const { location, related } = provenanceFor(entity, path);
          const otherLocation = provenanceFor(other, path).location;
          diagnostics.push({
            ...location,
            kind: 'unique_conflict',
            message: `Another Entity has the same unique value for '${name}.${col.name}'.`,
            name: entity.name,
            path,
            related: [...related, otherLocation],
            severity: 'error'
          });
        } else {
          seenValues.set(key, entity);
        }
      }
    }
  }
};

const findUsedAtoms = (composition: EDLComposition): Set<string> => {
  const atomsByName = new Map(composition.atoms.map(a => [a.name, a]));
  const used = new Set<string>();
  const mark = (name: string) => {
    if (used.has(name)) {
      return;
    }
    used.add(name);
    for (const base of atomsByName.get(name)?.extends ?? []) {
      mark(base);
    }
  };
  for (const entity of composition.entities) {
    for (const base of entity.extends) {
      mark(base);
    }
  }
  return used;
};

/**
 * Resolves References inside an unused Atom against the Composition's Entities,
 * reporting any broken Reference as a warning without mutating the Composition.
 */
const resolveAtomComponents = (
  atom: ComposedEntity & { name: string },
  entities: readonly ComposedEntity[],
  pushWarning: (warning: CheckDiagnostic) => void
): { components: ComponentData; failedPaths: Set<string> } => {
  const named = new Map<string, ComposedEntity>();
  for (const entity of entities) {
    if (entity.name) {
      named.set(entity.name, entity);
    }
  }
  const failedPaths = new Set<string>();
  const active = new Set<object>();
  const resolveValue = (value: unknown, basePath: string[]): unknown =>
    walk(
      value,
      (ref, path) => {
        const location = ref.location ?? provenanceFor(atom, path).location;
        const warn = (kind: string, message: string) => {
          if (path.length >= 2) {
            failedPaths.add(`${path[0]}.${path[1]}`);
          }
          pushWarning({
            ...location,
            kind,
            message,
            name: atom.name,
            path,
            related: [],
            severity: 'warning'
          });
          return undefined;
        };
        if (active.has(ref)) {
          return warn(
            'circular',
            `Circular reference detected for '${ref.path}'`
          );
        }
        const [name = '', component, ...keys] = ref.path.slice(1).split('.');
        const target = named.get(name);
        if (!target) {
          return warn(
            'unknown_reference',
            `Unknown entity reference '${name}'`
          );
        }
        if (!component) {
          return ref;
        }
        if (!Object.hasOwn(target.components, component)) {
          return warn(
            'missing_component',
            `Component '${component}' not found on entity '${name}'`
          );
        }
        let current: unknown = target.components[component];
        for (const key of keys) {
          const numeric = /^-?\d+$/.test(key);
          if (
            !current ||
            typeof current !== 'object' ||
            isReference(current) ||
            Array.isArray(current) !== numeric ||
            !Object.hasOwn(current, key)
          ) {
            return warn(
              'missing_property',
              `Property '${[component, ...keys].join('.')}' not found`
            );
          }
          current = (current as Record<string, unknown>)[key];
        }
        active.add(ref);
        const resolved = resolveValue(current, [component, ...keys]);
        active.delete(ref);
        return resolved;
      },
      basePath
    );

  const components: ComponentData = Object.create(null);
  for (const [comp, fields] of Object.entries(atom.components)) {
    const resolvedFields: Record<string, unknown> = Object.create(null);
    for (const [prop, val] of Object.entries(fields)) {
      resolvedFields[prop] = resolveValue(val, [comp, prop]);
    }
    components[comp] = resolvedFields;
  }
  return { components, failedPaths };
};

const checkUnusedAtoms = ({
  composition,
  defs,
  diagnostics,
  hasCatalogue,
  ids,
  skippedComponents
}: {
  composition: EDLComposition;
  defs: ReadonlyMap<string, Component>;
  diagnostics: CheckDiagnostic[];
  hasCatalogue: boolean;
  ids: ReadonlyMap<string, number>;
  skippedComponents: Map<string, EDLLocation>;
}) => {
  const usedAtoms = findUsedAtoms(composition);
  // Report an inherited mistake once at its winning token (for the first
  // unused Atom in declaration order) rather than repeating it for every child.
  const seenAtomSites = new Set<string>();
  const pushAtomWarning = (warning: CheckDiagnostic) => {
    const siteKey = JSON.stringify([
      warning.source,
      warning.line,
      warning.column,
      warning.kind,
      warning.path ?? null
    ]);
    if (seenAtomSites.has(siteKey)) {
      return;
    }
    seenAtomSites.add(siteKey);
    diagnostics.push(warning);
  };
  const onUnknownComponent = recordSkippedComponent(skippedComponents);

  for (const atom of composition.atoms) {
    if (usedAtoms.has(atom.name)) {
      continue;
    }
    const { components, failedPaths } = resolveAtomComponents(
      atom,
      composition.entities,
      pushAtomWarning
    );
    const resolvedAtom: ComposedEntity = { ...atom, components };
    const onEidValue = makeEidHandler({
      entityCount: composition.entities.length,
      onDiagnostic: pushAtomWarning,
      outOfRangeSeverity: 'warning',
      ownerLabel: `unused Atom '${atom.name}'`
    });

    validateEntitySchema(resolvedAtom, defs, {
      allowUnknownComponents: !hasCatalogue,
      checkOmittedRequired: false,
      onEidValue,
      onIssue: found => {
        pushAtomWarning({
          ...found.location,
          kind: found.kind,
          message: found.message,
          name: atom.name,
          path: found.path,
          related: found.related,
          severity: 'warning'
        });
      },
      onUnknownComponent,
      resolveProperty: ({ col, component, present, raw }) => {
        if (!present) {
          return { skip: true, value: undefined };
        }
        if (raw === undefined && failedPaths.has(`${component}.${col.name}`)) {
          return { skip: true, value: undefined };
        }
        return { value: bindSymbolicIds(raw, ids) };
      }
    });
  }
};

export type CheckEntryOptions = {
  /** Pre-defined Host Components from a Component catalogue, if available */
  catalogue?: readonly Component[];
  /** File path of the entry point (needed for relative includes) */
  path?: string;
  /** Custom file reader (defaults to `fs.readFileSync`) */
  readFile?: (file: string) => string;
  /** Named include roots */
  roots?: Readonly<Record<string, string>>;
  /** EDL source text (if omitted, read from `path`) */
  text?: string;
};

/**
 * Checks one EDL entry point (and its included files) for Build-failing errors
 * and authoring warnings without opening a World.
 */
export const checkEntry = (options: CheckEntryOptions): CheckEntryResult => {
  const { catalogue, path: rawPath, readFile = read, roots = {} } = options;
  const entryPath = rawPath ? resolve(rawPath) : undefined;
  const entryLabel = entryPath ?? '<input>';
  const entryText =
    options.text !== undefined ? options.text : readFile(entryPath!);

  // 1. Parse every reachable file first; emit no semantic diagnostics on syntax/include errors.
  const { errors: parseErrors, files } = collectReachableAndParse(
    entryText,
    entryPath,
    roots,
    readFile
  );
  if (parseErrors.length > 0) {
    return {
      diagnostics: sortDiagnostics(parseErrors),
      entry: entryLabel,
      ok: false
    };
  }

  const diagnostics: CheckDiagnostic[] = [];
  const textByPath = new Map<string, string>();
  for (const file of files) {
    textByPath.set(file.path, file.text);
    diagnostics.push(...findDuplicateMapKeys(file.text, file.path));
  }

  // 2. Compose using the already-read file snapshots.
  let composition: EDLComposition;
  try {
    composition = composeEDL(entryText, {
      path: entryPath,
      readFile: file => {
        const cached = textByPath.get(file);
        return cached !== undefined ? cached : readFile(file);
      },
      roots
    });
  } catch (error) {
    if (!(error instanceof EDLError)) {
      throw error;
    }
    if (error.diagnostics.length > 0) {
      for (const diag of error.diagnostics) {
        diagnostics.push({ ...diag, severity: 'error' });
      }
    } else {
      diagnostics.push({
        column: 1,
        kind: error instanceof EDLIncludeError ? 'include' : 'syntax',
        line: 1,
        message: error.message,
        related: [],
        severity: 'error',
        source: entryLabel
      });
    }
    return {
      diagnostics: sortDiagnostics(diagnostics),
      entry: entryLabel,
      ok: false
    };
  }

  // 3. Semantic and schema checks matching an empty-World Build.
  checkRenames(composition, diagnostics);

  const hasCatalogue = catalogue !== undefined;
  const { defs, pendingBadDefaults } = applyDefinitions(
    composition,
    catalogue,
    entryLabel,
    diagnostics
  );

  // In an empty-World Build, entities receive sequential IDs 1..N in order.
  const ids = new Map<string, number>();
  for (const [i, entity] of composition.entities.entries()) {
    if (entity.name) {
      ids.set(entity.name, i + 1);
    }
  }
  const skippedComponents = new Map<string, EDLLocation>();

  const { materialised, triggeredBadDefaults } = checkEntities({
    composition,
    defs,
    diagnostics,
    hasCatalogue,
    ids,
    skippedComponents
  });

  for (const bad of pendingBadDefaults) {
    if (!triggeredBadDefaults.has(`${bad.component}.${bad.colName}`)) {
      diagnostics.push({
        ...bad.location,
        kind: 'invalid_default',
        message: bad.message,
        path: [bad.component, bad.colName],
        related: [],
        severity: 'warning'
      });
    }
  }

  checkUniqueness(defs, materialised, diagnostics);
  checkUnusedAtoms({
    composition,
    defs,
    diagnostics,
    hasCatalogue,
    ids,
    skippedComponents
  });

  for (const [comp, location] of skippedComponents) {
    diagnostics.push({
      ...location,
      kind: 'unchecked_component',
      message: `Component '${comp}' is not declared by any def block and no catalogue was provided; schema checks skipped.`,
      path: [comp],
      related: [],
      severity: 'warning'
    });
  }

  const sorted = sortDiagnostics(diagnostics);
  return {
    diagnostics: sorted,
    entry: entryLabel,
    ok: !sorted.some(d => d.severity === 'error')
  };
};

export type CheckFilesOptions = {
  catalogue?: readonly Component[];
  entries: readonly string[];
  readFile?: (file: string) => string;
  roots?: Readonly<Record<string, string>>;
};

/** Checks one or more entry point files and aggregates their diagnostics. */
export const checkFiles = (options: CheckFilesOptions): CheckResult => {
  const entries = new Set(options.entries.map(entry => resolvePath(entry)));
  return combineChecks(
    [...entries].map(path =>
      checkEntry({
        catalogue: options.catalogue,
        path,
        readFile: options.readFile,
        roots: options.roots
      })
    )
  );
};

const groupDiagnostics = (items: readonly CheckDiagnostic[]) => {
  const groups = new Map<
    string,
    { diagnostic: CheckDiagnostic; via: Set<string> }
  >();
  for (const { entry, ...diagnostic } of items) {
    const key = JSON.stringify(diagnostic);
    const group = groups.get(key) ?? { diagnostic, via: new Set<string>() };
    if (entry) {
      group.via.add(entry);
    }
    groups.set(key, group);
  }
  return [...groups.values()];
};

/** A shared diagnostic applies to all entries unless its entry is named. */
export const combineChecks = (
  results: readonly CheckEntryResult[]
): CheckResult => {
  const groups = groupDiagnostics(
    results.flatMap(({ diagnostics, entry }) =>
      diagnostics.map(d => ({ ...d, entry }))
    )
  );
  const diagnostics = sortDiagnostics(
    groups.flatMap(({ diagnostic, via }) =>
      via.size === results.length
        ? [diagnostic]
        : [...via].map(entry => ({ ...diagnostic, entry }))
    )
  );
  return {
    diagnostics,
    entries: results.map(r => r.entry),
    ok: results.every(r => r.ok),
    version: CHECK_OUTPUT_VERSION
  };
};

/** Formats diagnostics for human readers (`file:line:column ...`). */
export const formatDiagnosticsText = (
  result: CheckResult,
  cwd: string = process.cwd()
): string => {
  if (result.diagnostics.length === 0) {
    return '';
  }
  const lines: string[] = [];
  for (const { diagnostic: d, via } of groupDiagnostics(result.diagnostics)) {
    const at = `${displayPath(d.source, cwd)}:${d.line}:${d.column}`;
    const entryNote =
      result.entries.length > 1 && via.size
        ? ` (via ${[...via].map(entry => displayPath(entry, cwd)).join(', ')})`
        : '';
    lines.push(`${at} ${d.severity} [${d.kind}]: ${d.message}${entryNote}`);
    for (const rel of d.related) {
      lines.push(
        `  related: ${displayPath(rel.source, cwd)}:${rel.line}:${rel.column}`
      );
    }
  }
  return `${lines.join('\n')}\n`;
};

/** Formats diagnostics as a single versioned JSON document. */
export const formatDiagnosticsJson = (result: CheckResult): string =>
  `${JSON.stringify(
    {
      diagnostics: result.diagnostics,
      entries: result.entries,
      ok: result.ok,
      version: result.version
    },
    null,
    2
  )}\n`;
