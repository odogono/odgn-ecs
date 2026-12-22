import { readFileSync } from 'node:fs';
import { relative, resolve as resolvePath } from 'node:path';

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
  type EDLNode
} from '@odgn/ecs/internal/edl';
import {
  StoreError,
  changes,
  defaultValue,
  toJSON,
  type Component
} from '@odgn/ecs/store';

import { findDuplicateMapKeys } from './map-keys';
import {
  CHECK_OUTPUT_VERSION,
  type CheckDiagnostic,
  type CheckEntryResult,
  type CheckResult
} from './types';

const DYNAMIC_DEFAULTS = new Set([
  'current_timestamp',
  'current_time',
  'current_date'
]);

const compareCodePoints = (a: string, b: string) =>
  a < b ? -1 : a > b ? 1 : 0;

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
      d.message
    ]);
    if (seen.has(key)) {
      return false;
    }
    seen.add(key);
    return true;
  });
};

const resolveIncludeTarget = (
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

/**
 * Extracts `include "..."` / `include '...'` lines from a file that failed to
 * parse, so other reachable files can still be checked for parse errors.
 */
const scanIncludesFromBrokenSource = (
  text: string,
  source: string
): { location: EDLLocation; path: string }[] => {
  const includes: { location: EDLLocation; path: string }[] = [];
  const lines = text.split(/\r?\n/);
  let openQuote: '"' | "'" | undefined;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (!openQuote) {
      const match =
        /^([\t ]*)include[\t ]+(?:"([^"\\]*(?:\\.[^"\\]*)*)"|'([^'\\]*(?:\\.[^'\\]*)*)')[\t ]*(?:#.*)?$/.exec(
          line
        );
      if (match) {
        const raw = match[2] ?? match[3] ?? '';
        const unescaped = raw.replaceAll(/\\(["'\\nrt])/g, (_m, ch: string) =>
          ch === 'n' ? '\n' : ch === 'r' ? '\r' : ch === 't' ? '\t' : ch
        );
        includes.push({
          location: {
            column: Array.from(match[1]!).length + 1,
            line: i + 1,
            source
          },
          path: unescaped
        });
        continue;
      }
    }
    // Track multiline string quotes so an `include` inside text is ignored.
    for (let j = 0; j < line.length; j++) {
      const ch = line[j]!;
      if (openQuote) {
        if (ch === '\\') {
          j++;
        } else if (ch === openQuote) {
          openQuote = undefined;
        }
      } else if (ch === '#') {
        break;
      } else if (ch === '"' || ch === "'") {
        openQuote = ch;
      }
    }
  }
  return includes;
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
  const startSource = entryPath ?? '<input>';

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
        includes = scanIncludesFromBrokenSource(text, source);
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
  warnings: CheckDiagnostic[]
): ComponentData => {
  const named = new Map<string, ComposedEntity>();
  for (const entity of entities) {
    if (entity.name) {
      named.set(entity.name, entity);
    }
  }
  const active = new Set<object>();
  const resolveValue = (value: unknown, basePath: string[]): unknown =>
    walk(
      value,
      (ref, path) => {
        const location = ref.location ?? provenanceFor(atom, path).location;
        const warn = (kind: string, message: string) => {
          warnings.push({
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

  const out: ComponentData = Object.create(null);
  for (const [comp, fields] of Object.entries(atom.components)) {
    const resolvedFields: Record<string, unknown> = Object.create(null);
    for (const [prop, val] of Object.entries(fields)) {
      resolvedFields[prop] = resolveValue(val, [comp, prop]);
    }
    out[comp] = resolvedFields;
  }
  return out;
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
  const {
    catalogue,
    path: rawPath,
    readFile = (file: string) => readFileSync(file, 'utf8'),
    roots = {}
  } = options;
  const entryPath = rawPath ? resolve(rawPath) : undefined;
  const entryLabel = entryPath ?? '<input>';
  const entryText =
    options.text !== undefined ? options.text : readFile(entryPath!);

  // 1. Parse every reachable file first. On any parse/include error, emit no
  // semantic diagnostics for this entry point.
  const { errors: parseErrors, files } = collectReachableAndParse(
    entryText,
    entryPath,
    roots,
    readFile
  );
  if (parseErrors.length > 0) {
    const diagnostics = sortDiagnostics(parseErrors);
    return {
      diagnostics,
      entry: entryLabel,
      ok: false
    };
  }

  const diagnostics: CheckDiagnostic[] = [];

  // 2. Warn on map literals that repeat a key across all reachable files.
  const textByPath = new Map<string, string>();
  for (const file of files) {
    textByPath.set(file.path, file.text);
    diagnostics.push(...findDuplicateMapKeys(file.text, file.path));
  }

  // 3. Compose using the already-read file snapshots.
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
    const sorted = sortDiagnostics(diagnostics);
    return {
      diagnostics: sorted,
      entry: entryLabel,
      ok: false
    };
  }

  // 4. Check `was` renames against current Definition names (Build rejects
  // `entity b was a` when `a` is also defined in the EDL).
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

  // 5. Apply `def` blocks over the catalogue as a Build does.
  const hasCatalogue = catalogue !== undefined;
  const defs = new Map<string, Component>(
    (catalogue ?? []).map(c => [c.name, c])
  );
  const pendingBadDefaults: {
    colName: string;
    component: string;
    location: EDLLocation;
    message: string;
  }[] = [];

  for (const def of composition.definitions) {
    const loc: EDLLocation = def.location ?? {
      column: 1,
      line: 1,
      source: entryLabel
    };
    const old = defs.get(def.id);
    let next: Component;
    try {
      next = defineFromEDL(def, old, {
        checkDefaults: false,
        strictTypes: true
      });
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

    if (old) {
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
    } else {
      defs.set(def.id, next);
      for (const { col, error } of checkComponentDefaults(next)) {
        pendingBadDefaults.push({
          colName: col.name,
          component: def.id,
          location: loc,
          message: error.message
        });
      }
    }
  }

  // 6. Validate every composed Entity (named and anonymous) against `defs`.
  // In an empty-World Build, entities receive sequential IDs 1..N in order.
  const entityCount = composition.entities.length;
  const ids = new Map<string, number>();
  for (const [i, entity] of composition.entities.entries()) {
    if (entity.name) {
      ids.set(entity.name, i + 1);
    }
  }

  const skippedComponents = new Map<string, EDLLocation>();
  const triggeredBadDefaults = new Set<string>();
  const materialised: { data: ComponentData; entity: ComposedEntity }[] = [];

  for (const entity of composition.entities) {
    const data = validateEntitySchema(entity, defs, {
      allowUnknownComponents: !hasCatalogue,
      onEidValue: ({ component, entity: ent, path, present, raw, value }) => {
        const { location, related } = provenanceFor(ent, path);
        if (value < 1 || value > entityCount) {
          diagnostics.push({
            ...location,
            kind: 'unknown_reference',
            message: `Entity ID ${value} in '${component}.${path[1]}' does not exist in this Build.`,
            name: ent.name,
            path,
            related,
            severity: 'error'
          });
        } else if (present && !isReference(raw)) {
          diagnostics.push({
            ...location,
            kind: 'raw_eid_reference',
            message: `Raw entity ID ${value} in '${component}.${path[1]}' depends on allocation order; use a $name Reference instead.`,
            name: ent.name,
            path,
            related,
            severity: 'warning'
          });
        }
      },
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
      onUnknownComponent: (comp, ent) => {
        if (!skippedComponents.has(comp)) {
          skippedComponents.set(comp, provenanceFor(ent, [comp]).location);
        }
      },
      resolveProperty: ({ present, raw }) => ({
        value: present
          ? walk(raw, ref => ids.get(ref.path.slice(1)) ?? ref)
          : undefined
      })
    });
    materialised.push({ data, entity });
  }

  // 7. Warn on unused invalid `def` defaults that no Entity triggered.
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

  // 8. Check uniqueness constraints across all Entities.
  for (const [name, def] of defs) {
    for (const col of def.columns) {
      if (!col.unique) {
        continue;
      }
      const path = [name, col.name];
      const seenValues = new Map<string, ComposedEntity>();
      for (const { data, entity } of materialised) {
        const compData = data[name];
        if (!compData) {
          continue;
        }
        const omittedDynamic =
          !Object.hasOwn(entity.components[name] ?? {}, col.name) &&
          typeof col.default === 'string' &&
          DYNAMIC_DEFAULTS.has(col.default);
        if (omittedDynamic) {
          continue;
        }
        const raw = compData[col.name];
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

  // 9. Warn on schema or value mistakes in unused Atoms.
  const usedAtoms = findUsedAtoms(composition);
  for (const atom of composition.atoms) {
    if (usedAtoms.has(atom.name)) {
      continue;
    }
    const atomWarnings: CheckDiagnostic[] = [];
    const resolvedComponents = resolveAtomComponents(
      atom,
      composition.entities,
      atomWarnings
    );
    diagnostics.push(...atomWarnings);
    const resolvedAtom: ComposedEntity = {
      ...atom,
      components: resolvedComponents
    };
    validateEntitySchema(resolvedAtom, defs, {
      allowUnknownComponents: !hasCatalogue,
      checkOmittedRequired: false,
      onEidValue: ({ component, entity: ent, path, present, raw, value }) => {
        if (!present || isReference(raw)) {
          return;
        }
        const { location, related } = provenanceFor(ent, path);
        diagnostics.push({
          ...location,
          kind:
            value < 1 || value > entityCount
              ? 'unknown_reference'
              : 'raw_eid_reference',
          message:
            value < 1 || value > entityCount
              ? `Entity ID ${value} in unused Atom '${atom.name}' (${component}.${path[1]}) does not exist in this Build.`
              : `Raw entity ID ${value} in unused Atom '${atom.name}' (${component}.${path[1]}) depends on allocation order; use a $name Reference instead.`,
          name: atom.name,
          path,
          related,
          severity: 'warning'
        });
      },
      onIssue: found => {
        diagnostics.push({
          ...found.location,
          kind: found.kind,
          message: found.message,
          name: atom.name,
          path: found.path,
          related: found.related,
          severity: 'warning'
        });
      },
      onUnknownComponent: (comp, ent) => {
        if (!skippedComponents.has(comp)) {
          skippedComponents.set(comp, provenanceFor(ent, [comp]).location);
        }
      },
      resolveProperty: ({ col, component, present, raw }) => {
        if (!present) {
          return { skip: true, value: undefined };
        }
        // Skip values that already failed Reference resolution above.
        if (
          raw === undefined &&
          atomWarnings.some(
            w => w.path?.[0] === component && w.path?.[1] === col.name
          )
        ) {
          return { skip: true, value: undefined };
        }
        return {
          value: walk(raw, ref => ids.get(ref.path.slice(1)) ?? ref)
        };
      }
    });
  }

  // 10. Report Components whose schema checks were skipped without a catalogue.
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
  const entries = options.entries.map(entry => resolvePath(entry));
  const multi = entries.length > 1;
  const all: CheckDiagnostic[] = [];

  for (const entry of entries) {
    const result = checkEntry({
      catalogue: options.catalogue,
      path: entry,
      readFile: options.readFile,
      roots: options.roots
    });
    for (const diag of result.diagnostics) {
      all.push(multi ? { ...diag, entry } : diag);
    }
  }

  const diagnostics = sortDiagnostics(all);
  return {
    diagnostics,
    entries,
    ok: !diagnostics.some(d => d.severity === 'error'),
    version: CHECK_OUTPUT_VERSION
  };
};

const displayPath = (file: string, cwd: string): string => {
  if (file === '<input>') {
    return file;
  }
  const rel = relative(cwd, file);
  return rel && !rel.startsWith('..') ? rel : file;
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
  for (const d of result.diagnostics) {
    const at = `${displayPath(d.source, cwd)}:${d.line}:${d.column}`;
    const entryNote =
      result.entries.length > 1 && d.entry
        ? ` (via ${displayPath(d.entry, cwd)})`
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
