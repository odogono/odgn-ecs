import { readdirSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';

import {
  isReference,
  type ComposedEntity,
  type EDLContribution,
  type EDLLocation
} from '@odgn/ecs/edl';
import { compareCodePoints } from '@odgn/ecs/internal/edl';
import {
  COLUMN_TYPES,
  stableJson,
  type Column,
  type Component
} from '@odgn/ecs/store';

import { formatEDL } from '../format';
import type {
  BlockDeclaration,
  ColumnDefNode,
  ComponentDefDeclaration,
  ComponentNode,
  IncludeDeclaration,
  NameNode,
  PropertyNode,
  ReferenceValueNode,
  SourceRange,
  TolerantDocument,
  TolerantValue
} from '../tolerant-parser';
import {
  computeLineStarts,
  edlLocationToLspRange,
  filePathToUri,
  fullDocumentRange,
  lspPositionToOffset,
  offsetInRange,
  offsetToLspPosition,
  sourceRangeToLspRange
} from './positions';
import {
  LSP_COMPLETION_ITEM_KIND,
  LSP_SYMBOL_KIND,
  type LspCompletionItem,
  type LspDocumentSymbol,
  type LspHover,
  type LspLocation,
  type LspPosition,
  type LspRange,
  type LspTextEdit
} from './protocol';
import {
  locateCatalogueTarget,
  resolveIncludePath,
  type EdlWorkspace,
  type EntryContext
} from './workspace';

type CursorTarget =
  | { decl: BlockDeclaration; kind: 'atom_name'; name: NameNode }
  | { base: NameNode; decl: BlockDeclaration; kind: 'base_ref' }
  | { comp: ComponentNode; decl: BlockDeclaration; kind: 'component_name' }
  | { col: ColumnDefNode; decl: ComponentDefDeclaration; kind: 'def_column' }
  | { decl: ComponentDefDeclaration; kind: 'def_name'; name: NameNode }
  | { decl: BlockDeclaration; kind: 'entity_name'; name: NameNode }
  | {
      decl: IncludeDeclaration;
      kind: 'include';
      path: string;
      range: SourceRange;
    }
  | { decl: BlockDeclaration; kind: 'override_target'; name: NameNode }
  | {
      comp: ComponentNode;
      decl: BlockDeclaration;
      kind: 'property';
      prop: PropertyNode;
    }
  | {
      comp: ComponentNode;
      decl: BlockDeclaration;
      kind: 'reference';
      prop: PropertyNode;
      ref: ReferenceValueNode;
      segmentIndex: number;
    }
  | { decl: BlockDeclaration; kind: 'was_name'; oldName: NameNode };

const findReferenceInValue = (
  value: TolerantValue | undefined,
  offset: number
): ReferenceValueNode | undefined => {
  if (!value || !offsetInRange(offset, value.range)) {
    return undefined;
  }
  if (value.kind === 'reference') {
    return value;
  }
  if (value.kind === 'array') {
    for (const elem of value.elements) {
      const hit = findReferenceInValue(elem.value, offset);
      if (hit) {
        return hit;
      }
    }
  }
  if (value.kind === 'map') {
    for (const pair of value.pairs) {
      const hit = findReferenceInValue(pair.value, offset);
      if (hit) {
        return hit;
      }
    }
  }
  return undefined;
};

const referenceSegmentAtOffset = (
  ref: ReferenceValueNode,
  offset: number
): number => {
  if (ref.segments.length <= 1) {
    return 0;
  }
  let cursor = ref.range.start.offset + 1; // after '$'
  for (let i = 0; i < ref.segments.length; i++) {
    const segEnd = cursor + ref.segments[i]!.length;
    if (offset <= segEnd) {
      return i;
    }
    cursor = segEnd + 1; // skip '.'
  }
  return ref.segments.length - 1;
};

const findTargetAtOffset = (
  doc: TolerantDocument,
  offset: number
): CursorTarget | undefined => {
  for (const decl of doc.declarations) {
    if (!offsetInRange(offset, decl.range)) {
      continue;
    }
    if (decl.kind === 'include') {
      if (decl.path && offsetInRange(offset, decl.path.range)) {
        return {
          decl,
          kind: 'include',
          path: decl.path.value,
          range: decl.path.range
        };
      }
      return undefined;
    }
    if (decl.kind === 'def') {
      if (decl.name && offsetInRange(offset, decl.name.range)) {
        return { decl, kind: 'def_name', name: decl.name };
      }
      for (const col of decl.columns) {
        if (offsetInRange(offset, col.name.range)) {
          return { col, decl, kind: 'def_column' };
        }
      }
      return undefined;
    }
    if (decl.kind === 'error') {
      return undefined;
    }
    // BlockDeclaration: atom | entity | override
    if (decl.name && offsetInRange(offset, decl.name.range)) {
      if (decl.kind === 'override') {
        return { decl, kind: 'override_target', name: decl.name };
      }
      if (decl.kind === 'atom') {
        return { decl, kind: 'atom_name', name: decl.name };
      }
      return { decl, kind: 'entity_name', name: decl.name };
    }
    if (decl.was?.oldName && offsetInRange(offset, decl.was.oldName.range)) {
      return { decl, kind: 'was_name', oldName: decl.was.oldName };
    }
    if (decl.bases && offsetInRange(offset, decl.bases.range)) {
      for (const base of decl.bases.bases) {
        if (offsetInRange(offset, base.range)) {
          return { base, decl, kind: 'base_ref' };
        }
      }
    }
    for (const comp of decl.components) {
      if (!offsetInRange(offset, comp.range)) {
        continue;
      }
      if (offsetInRange(offset, comp.name.range)) {
        return { comp, decl, kind: 'component_name' };
      }
      for (const prop of comp.properties) {
        if (!offsetInRange(offset, prop.range)) {
          continue;
        }
        if (offsetInRange(offset, prop.name.range)) {
          return { comp, decl, kind: 'property', prop };
        }
        const ref = findReferenceInValue(prop.value, offset);
        if (ref) {
          return {
            comp,
            decl,
            kind: 'reference',
            prop,
            ref,
            segmentIndex: referenceSegmentAtOffset(ref, offset)
          };
        }
        return { comp, decl, kind: 'property', prop };
      }
    }
  }
  return undefined;
};

const dedupeLocations = (locations: readonly LspLocation[]): LspLocation[] => {
  const seen = new Set<string>();
  const out: LspLocation[] = [];
  for (const loc of locations) {
    const key = `${loc.uri}:${loc.range.start.line}:${loc.range.start.character}:${loc.range.end.line}:${loc.range.end.character}`;
    if (!seen.has(key)) {
      seen.add(key);
      out.push(loc);
    }
  }
  return out;
};

const makeDocLocation = (
  filePath: string,
  doc: TolerantDocument,
  range: SourceRange
): LspLocation => ({
  range: sourceRangeToLspRange(doc.source, range),
  uri: filePathToUri(filePath)
});

const findDefLocations = (
  entry: EntryContext,
  componentName: string,
  columnName?: string
): LspLocation[] => {
  const locations: LspLocation[] = [];
  for (const [docPath, doc] of entry.reachableDocs) {
    for (const decl of doc.declarations) {
      if (decl.kind !== 'def' || decl.name?.value !== componentName) {
        continue;
      }
      if (columnName) {
        const col = decl.columns.find(c => c.name.value === columnName);
        if (col) {
          locations.push(makeDocLocation(docPath, doc, col.name.range));
        }
      } else {
        locations.push(makeDocLocation(docPath, doc, decl.name.range));
      }
    }
  }
  if (locations.length > 0) {
    return locations;
  }
  if (entry.cataloguePath && entry.catalogueText) {
    const catLoc = locateCatalogueTarget(
      entry.cataloguePath,
      entry.catalogueText,
      componentName,
      columnName
    );
    if (catLoc) {
      locations.push(catLoc);
    }
  }
  return locations;
};

const findNamedBlockLocations = (
  entry: EntryContext,
  kind: 'atom' | 'entity',
  name: string
): LspLocation[] => {
  const locations: LspLocation[] = [];
  for (const [docPath, doc] of entry.reachableDocs) {
    for (const decl of doc.declarations) {
      if (decl.kind === kind && decl.name?.value === name) {
        locations.push(makeDocLocation(docPath, doc, decl.name.range));
      }
    }
  }
  return locations;
};

const edlLocToLspLocation = (
  edlWorkspace: EdlWorkspace,
  entry: EntryContext,
  loc: EDLLocation,
  preferPropertyName?: { comp: string; prop: string }
): LspLocation => {
  const abs = resolve(loc.source);
  const doc =
    entry.reachableDocs.get(abs) ?? edlWorkspace.getTolerantDocument(abs);
  if (doc && preferPropertyName) {
    for (const decl of doc.declarations) {
      if (
        decl.kind !== 'atom' &&
        decl.kind !== 'entity' &&
        decl.kind !== 'override'
      ) {
        continue;
      }
      for (const comp of decl.components) {
        if (comp.name.value !== preferPropertyName.comp) {
          continue;
        }
        for (const prop of comp.properties) {
          if (
            prop.name.value === preferPropertyName.prop &&
            prop.name.range.start.line === loc.line &&
            prop.name.range.start.column === loc.column
          ) {
            return makeDocLocation(abs, doc, prop.name.range);
          }
        }
      }
    }
  }
  const text = doc?.source ?? edlWorkspace.tryReadFile(abs);
  return {
    range: edlLocationToLspRange(text, loc),
    uri: filePathToUri(abs)
  };
};

type TolerantContribution = {
  doc: TolerantDocument;
  filePath: string;
  kind: 'atom' | 'entity' | 'override';
  name?: string;
  prop: PropertyNode;
};

/**
 * Fallback Provenance builder using the tolerant ASTs across reachable files
 * so Go-to-Definition and Hover keep working while a file has syntax errors.
 */
const collectTolerantPropertyHistory = (
  entry: EntryContext,
  targetDecl: BlockDeclaration,
  targetFilePath: string,
  compName: string,
  propName: string
): TolerantContribution[] => {
  const atomsByName = new Map<
    string,
    { decl: BlockDeclaration; doc: TolerantDocument; filePath: string }
  >();
  const entitiesByName = new Map<
    string,
    { decl: BlockDeclaration; doc: TolerantDocument; filePath: string }
  >();
  const overridesByName = new Map<
    string,
    { decl: BlockDeclaration; doc: TolerantDocument; filePath: string }[]
  >();

  for (const [filePath, doc] of entry.reachableDocs) {
    for (const decl of doc.declarations) {
      if (decl.kind === 'atom' && decl.name) {
        atomsByName.set(decl.name.value, { decl, doc, filePath });
      } else if (decl.kind === 'entity' && decl.name) {
        entitiesByName.set(decl.name.value, { decl, doc, filePath });
      } else if (decl.kind === 'override' && decl.name) {
        const list = overridesByName.get(decl.name.value) ?? [];
        list.push({ decl, doc, filePath });
        overridesByName.set(decl.name.value, list);
      }
    }
  }

  const history: TolerantContribution[] = [];
  const pushOwnProp = (
    decl: BlockDeclaration,
    doc: TolerantDocument,
    filePath: string
  ) => {
    for (const comp of decl.components) {
      if (comp.name.value !== compName) {
        continue;
      }
      for (const prop of comp.properties) {
        if (prop.name.value === propName) {
          history.push({
            doc,
            filePath,
            kind: decl.kind,
            name: decl.name?.value,
            prop
          });
        }
      }
    }
  };

  const collectAtom = (atomName: string, visiting: Set<string>) => {
    if (visiting.has(atomName)) {
      return;
    }
    visiting.add(atomName);
    const found = atomsByName.get(atomName);
    if (!found) {
      return;
    }
    for (const base of found.decl.bases?.bases ?? []) {
      collectAtom(base.value, visiting);
    }
    pushOwnProp(found.decl, found.doc, found.filePath);
  };

  if (targetDecl.kind === 'atom') {
    const visiting = new Set<string>(
      targetDecl.name ? [targetDecl.name.value] : []
    );
    for (const base of targetDecl.bases?.bases ?? []) {
      collectAtom(base.value, visiting);
    }
    const targetDoc = entry.reachableDocs.get(targetFilePath);
    if (targetDoc) {
      pushOwnProp(targetDecl, targetDoc, targetFilePath);
    }
    return history;
  }

  if (targetDecl.kind === 'entity') {
    for (const base of targetDecl.bases?.bases ?? []) {
      collectAtom(base.value, new Set());
    }
    const targetDoc = entry.reachableDocs.get(targetFilePath);
    if (targetDoc) {
      pushOwnProp(targetDecl, targetDoc, targetFilePath);
    }
    if (targetDecl.name) {
      for (const ov of overridesByName.get(targetDecl.name.value) ?? []) {
        pushOwnProp(ov.decl, ov.doc, ov.filePath);
      }
    }
    return history;
  }

  // Override: start from target entity (bases + own), then overrides in order.
  const targetName = targetDecl.name?.value;
  if (targetName) {
    const entity = entitiesByName.get(targetName);
    if (entity) {
      for (const base of entity.decl.bases?.bases ?? []) {
        collectAtom(base.value, new Set());
      }
      pushOwnProp(entity.decl, entity.doc, entity.filePath);
    }
    for (const ov of overridesByName.get(targetName) ?? []) {
      pushOwnProp(ov.decl, ov.doc, ov.filePath);
    }
  }
  return history;
};

const findComposedOwner = (
  entry: EntryContext,
  decl: BlockDeclaration,
  filePath: string,
  compName: string,
  propName: string,
  prop: PropertyNode
): ComposedEntity | undefined => {
  const composition = entry.composition;
  if (!composition) {
    return undefined;
  }
  if (decl.kind === 'atom') {
    return decl.name
      ? composition.atoms.find(a => a.name === decl.name!.value)
      : undefined;
  }
  if (decl.kind === 'override') {
    return decl.name
      ? composition.entities.find(e => e.name === decl.name!.value)
      : undefined;
  }
  // Entity (named or anonymous)
  if (decl.name) {
    return composition.entities.find(e => e.name === decl.name!.value);
  }
  // Match anonymous entity by its exact declaration location or property site.
  return composition.entities.find(e => {
    if (
      !e.name &&
      resolve(e.location.source) === filePath &&
      e.location.line === decl.keywordRange.start.line &&
      e.location.column === decl.keywordRange.start.column
    ) {
      return true;
    }
    const hist = e.provenance[compName]?.[propName]?.history;
    return hist?.some(
      h =>
        resolve(h.location.source) === filePath &&
        h.location.line === prop.name.range.start.line &&
        h.location.column === prop.name.range.start.column
    );
  });
};

const matchesPropertyLocation = (
  loc: EDLLocation,
  filePath: string,
  prop: PropertyNode
): boolean =>
  resolve(loc.source) === filePath &&
  loc.line === prop.name.range.start.line &&
  loc.column === prop.name.range.start.column;

/** Resolves LSP `textDocument/definition` at `position` in `filePath`. */
export const provideDefinition = (
  edlWorkspace: EdlWorkspace,
  filePath: string,
  position: LspPosition
): LspLocation[] => {
  const abs = resolve(filePath);
  const doc = edlWorkspace.getTolerantDocument(abs);
  if (!doc) {
    return [];
  }
  const offset = lspPositionToOffset(doc.source, position);
  const target = findTargetAtOffset(doc, offset);
  if (!target) {
    return [];
  }

  const ctx = edlWorkspace.resolveContext(abs);
  const results: LspLocation[] = [];

  for (const entry of ctx.entries) {
    switch (target.kind) {
      case 'include': {
        const resolved = resolveIncludePath(target.path, abs, entry.roots);
        if (resolved && edlWorkspace.fileExists(resolved)) {
          results.push({
            range: {
              end: { character: 0, line: 0 },
              start: { character: 0, line: 0 }
            },
            uri: filePathToUri(resolved)
          });
        }
        break;
      }

      case 'base_ref': {
        results.push(
          ...findNamedBlockLocations(entry, 'atom', target.base.value)
        );
        break;
      }

      case 'override_target': {
        results.push(
          ...findNamedBlockLocations(entry, 'entity', target.name.value)
        );
        break;
      }

      case 'component_name': {
        results.push(...findDefLocations(entry, target.comp.name.value));
        break;
      }

      case 'def_name': {
        if (entry.cataloguePath && entry.catalogueText) {
          const catLoc = locateCatalogueTarget(
            entry.cataloguePath,
            entry.catalogueText,
            target.name.value
          );
          if (catLoc) {
            results.push(catLoc);
          }
        }
        break;
      }

      case 'def_column': {
        if (target.decl.name && entry.cataloguePath && entry.catalogueText) {
          const catLoc = locateCatalogueTarget(
            entry.cataloguePath,
            entry.catalogueText,
            target.decl.name.value,
            target.col.name.value
          );
          if (catLoc) {
            results.push(catLoc);
          }
        }
        break;
      }

      case 'property': {
        const compName = target.comp.name.value;
        const propName = target.prop.name.value;
        const owner = findComposedOwner(
          entry,
          target.decl,
          abs,
          compName,
          propName,
          target.prop
        );
        const history = owner?.provenance[compName]?.[propName]?.history;
        if (history && history.length > 0) {
          const idx = history.findIndex(h =>
            matchesPropertyLocation(h.location, abs, target.prop)
          );
          if (idx > 0) {
            results.push(
              edlLocToLspLocation(
                edlWorkspace,
                entry,
                history[idx - 1]!.location,
                {
                  comp: compName,
                  prop: propName
                }
              )
            );
          } else if (idx === 0) {
            results.push(...findDefLocations(entry, compName, propName));
          }
        } else {
          // Broken-file fallback using tolerant ASTs across reachable files.
          const tolHistory = collectTolerantPropertyHistory(
            entry,
            target.decl,
            abs,
            compName,
            propName
          );
          const idx = tolHistory.findIndex(
            h =>
              h.filePath === abs &&
              h.prop.name.range.start.offset ===
                target.prop.name.range.start.offset
          );
          if (idx > 0) {
            const prev = tolHistory[idx - 1]!;
            results.push(
              makeDocLocation(prev.filePath, prev.doc, prev.prop.name.range)
            );
          } else {
            results.push(...findDefLocations(entry, compName, propName));
          }
        }
        break;
      }

      case 'reference': {
        const [entityName, compName, propName] = target.ref.segments;
        if (!entityName) {
          break;
        }
        if (target.segmentIndex === 0 || !compName) {
          results.push(...findNamedBlockLocations(entry, 'entity', entityName));
          break;
        }
        const composed = entry.composition?.entities.find(
          e => e.name === entityName
        );
        if (target.segmentIndex === 1 || !propName) {
          const compWinner =
            composed?.componentProvenance[compName]?.winner.location;
          if (compWinner) {
            results.push(edlLocToLspLocation(edlWorkspace, entry, compWinner));
          } else {
            const defLocs = findDefLocations(entry, compName);
            if (defLocs.length > 0) {
              results.push(...defLocs);
            } else {
              results.push(
                ...findNamedBlockLocations(entry, 'entity', entityName)
              );
            }
          }
          break;
        }
        const propWinner =
          composed?.provenance[compName]?.[propName]?.winner.location;
        if (propWinner) {
          results.push(
            edlLocToLspLocation(edlWorkspace, entry, propWinner, {
              comp: compName,
              prop: propName
            })
          );
        } else {
          // Broken-file fallback: find property on the target entity/overrides/bases.
          let targetEntityDecl:
            { decl: BlockDeclaration; filePath: string } | undefined;
          for (const [docPath, d] of entry.reachableDocs) {
            for (const decl of d.declarations) {
              if (decl.kind === 'entity' && decl.name?.value === entityName) {
                targetEntityDecl = { decl, filePath: docPath };
              }
            }
          }
          if (targetEntityDecl) {
            const fakeOverride: BlockDeclaration = {
              components: [],
              keywordRange: targetEntityDecl.decl.keywordRange,
              kind: 'override',
              name: targetEntityDecl.decl.name,
              range: targetEntityDecl.decl.range
            };
            const tolHistory = collectTolerantPropertyHistory(
              entry,
              fakeOverride,
              targetEntityDecl.filePath,
              compName,
              propName
            );
            const last = tolHistory.at(-1);
            if (last) {
              results.push(
                makeDocLocation(last.filePath, last.doc, last.prop.name.range)
              );
            } else {
              results.push(...findDefLocations(entry, compName, propName));
            }
          }
        }
        break;
      }

      case 'atom_name':
      case 'entity_name':
      case 'was_name':
        break;
    }
  }

  return dedupeLocations(results);
};

const formatDisplayValue = (value: unknown): string => {
  if (isReference(value)) {
    return value.path;
  }
  if (value === undefined) {
    return 'undefined';
  }
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
};

const formatColumnSignature = (col: Column): string => {
  const parts: string[] = [col.type];
  parts.push(col.optional ? 'null' : 'not null');
  if (col.unique) {
    parts.push('is_unique');
  }
  if (col.default !== null && col.default !== undefined) {
    parts.push(`default ${JSON.stringify(col.default)}`);
  }
  return parts.join(' ');
};

const formatRelativeLocation = (loc: EDLLocation, baseDir: string): string => {
  const abs = resolve(loc.source);
  const rel = relative(baseDir, abs);
  const shown = rel && !rel.startsWith('..') ? rel : abs;
  return `${shown}:${loc.line}:${loc.column}`;
};

const formatContributionLine = (
  contrib: EDLContribution,
  baseDir: string,
  isWinner: boolean
): string => {
  const subject = contrib.name
    ? `${contrib.kind} ${contrib.name}`
    : contrib.kind;
  const where = formatRelativeLocation(contrib.location, baseDir);
  const marker = isWinner ? ' *(effective)*' : '';
  return `- \`${subject}\` = \`${formatDisplayValue(contrib.value)}\` — \`${where}\`${marker}`;
};

const formatComponentDoc = (comp: Component, sourceLabel: string): string => {
  const lines = [`**Component Definition \`${comp.name}\`** (${sourceLabel})`];
  if (comp.columns.length === 0) {
    lines.push('\n*Tag component (no columns).*');
  } else {
    lines.push('');
    for (const col of comp.columns) {
      lines.push(`- \`${col.name}\`: \`${formatColumnSignature(col)}\``);
    }
  }
  return lines.join('\n');
};

const hasEdlDef = (entry: EntryContext, compName: string): boolean => {
  if (entry.composition?.definitions.some(d => d.id === compName)) {
    return true;
  }
  for (const doc of entry.reachableDocs.values()) {
    for (const decl of doc.declarations) {
      if (decl.kind === 'def' && decl.name?.value === compName) {
        return true;
      }
    }
  }
  return false;
};

const formatTolerantContributionLine = (
  item: TolerantContribution,
  baseDir: string,
  isLatest: boolean
): string => {
  const subject = item.name ? `${item.kind} ${item.name}` : item.kind;
  const rawVal = item.prop.value
    ? item.doc.source.slice(
        item.prop.value.range.start.offset,
        item.prop.value.range.end.offset
      )
    : '?';
  const where = formatRelativeLocation(
    {
      column: item.prop.name.range.start.column,
      line: item.prop.name.range.start.line,
      source: item.filePath
    },
    baseDir
  );
  const marker = isLatest ? ' *(latest)*' : '';
  return `- \`${subject}\` = \`${rawVal}\` — \`${where}\`${marker}`;
};

/** Resolves LSP `textDocument/hover` at `position` in `filePath`. */
export const provideHover = (
  edlWorkspace: EdlWorkspace,
  filePath: string,
  position: LspPosition
): LspHover | null => {
  const abs = resolve(filePath);
  const doc = edlWorkspace.getTolerantDocument(abs);
  if (!doc) {
    return null;
  }
  const offset = lspPositionToOffset(doc.source, position);
  const target = findTargetAtOffset(doc, offset);
  if (!target) {
    return null;
  }

  const ctx = edlWorkspace.resolveContext(abs);
  const firstEntry = ctx.entries[0];
  if (!firstEntry) {
    return null;
  }
  const makeHover = (markdown: string, range?: SourceRange): LspHover => ({
    contents: { kind: 'markdown', value: markdown },
    range: range ? sourceRangeToLspRange(doc.source, range) : undefined
  });

  switch (target.kind) {
    case 'property': {
      const compName = target.comp.name.value;
      const propName = target.prop.name.value;
      const compDef = firstEntry.defs.get(compName);
      const colDef = compDef?.columns.find(c => c.name === propName);

      const header = colDef
        ? `**\`${compName}.${propName}\`**: \`${formatColumnSignature(colDef)}\``
        : `**\`${compName}.${propName}\`**`;

      type EntryPropView =
        | {
            composed: true;
            configDir: string;
            effectiveKey: string;
            effectiveValue: unknown;
            entryLabel: string;
            history: EDLContribution[];
          }
        | {
            composed: false;
            configDir: string;
            effectiveKey: string;
            entryLabel: string;
            latestRaw?: string;
            tolerantHistory: TolerantContribution[];
          };
      const views: EntryPropView[] = [];

      for (const entry of ctx.entries) {
        const owner = findComposedOwner(
          entry,
          target.decl,
          abs,
          compName,
          propName,
          target.prop
        );
        const hist = owner?.provenance[compName]?.[propName]?.history;
        if (owner && hist && hist.length > 0) {
          const effectiveValue = owner.components[compName]?.[propName];
          const effectiveKey = isReference(effectiveValue)
            ? `ref:${effectiveValue.path}`
            : stableJson(effectiveValue);
          views.push({
            composed: true,
            configDir: entry.configDir,
            effectiveKey,
            effectiveValue,
            entryLabel: entry.entryLabel,
            history: hist
          });
        } else {
          const tolHistory = collectTolerantPropertyHistory(
            entry,
            target.decl,
            abs,
            compName,
            propName
          );
          const last = tolHistory.at(-1);
          const latestRaw = last?.prop.value
            ? last.doc.source.slice(
                last.prop.value.range.start.offset,
                last.prop.value.range.end.offset
              )
            : undefined;
          views.push({
            composed: false,
            configDir: entry.configDir,
            effectiveKey: `uncomposed:${latestRaw ?? ''}`,
            entryLabel: entry.entryLabel,
            latestRaw,
            tolerantHistory: tolHistory
          });
        }
      }

      if (
        views.every(v => !v.composed && v.tolerantHistory.length === 0) &&
        !colDef
      ) {
        return null;
      }

      const distinctValues = new Set(views.map(v => v.effectiveKey));
      const allComposed = views.every(v => v.composed);
      const lines = [header];

      if (views.length === 1 || (allComposed && distinctValues.size === 1)) {
        const view = views[0]!;
        if (view.composed) {
          lines.push(
            '',
            `Effective value: \`${formatDisplayValue(view.effectiveValue)}\``,
            '',
            '**Provenance:**'
          );
          for (let i = 0; i < view.history.length; i++) {
            lines.push(
              formatContributionLine(
                view.history[i]!,
                view.configDir,
                i === view.history.length - 1
              )
            );
          }
        } else if (view.tolerantHistory.length > 0) {
          lines.push('', '**Provenance** *(entry did not compose)*:');
          for (let i = 0; i < view.tolerantHistory.length; i++) {
            lines.push(
              formatTolerantContributionLine(
                view.tolerantHistory[i]!,
                view.configDir,
                i === view.tolerantHistory.length - 1
              )
            );
          }
        }
      } else {
        lines.push('', 'Effective value differs across entry points:');
        for (const view of views) {
          if (view.composed) {
            lines.push(
              '',
              `**Entry \`${view.entryLabel}\`**: \`${formatDisplayValue(view.effectiveValue)}\``
            );
            for (let i = 0; i < view.history.length; i++) {
              lines.push(
                formatContributionLine(
                  view.history[i]!,
                  view.configDir,
                  i === view.history.length - 1
                )
              );
            }
          } else {
            const valNote =
              view.latestRaw !== undefined
                ? `\`${view.latestRaw}\` *(not composed)*`
                : '*(not composed)*';
            lines.push('', `**Entry \`${view.entryLabel}\`**: ${valNote}`);
            for (let i = 0; i < view.tolerantHistory.length; i++) {
              lines.push(
                formatTolerantContributionLine(
                  view.tolerantHistory[i]!,
                  view.configDir,
                  i === view.tolerantHistory.length - 1
                )
              );
            }
          }
        }
      }

      return makeHover(lines.join('\n'), target.prop.name.range);
    }

    case 'component_name':
    case 'def_name': {
      const compName =
        target.kind === 'component_name'
          ? target.comp.name.value
          : target.name.value;
      const compDef = firstEntry.defs.get(compName);
      if (!compDef) {
        return null;
      }
      const inCatalogue =
        firstEntry.catalogue?.some(c => c.name === compName) ?? false;
      const inDef = hasEdlDef(firstEntry, compName);
      const sourceLabel = inDef
        ? inCatalogue
          ? 'def, extending catalogue'
          : 'def'
        : 'catalogue';
      const range =
        target.kind === 'component_name'
          ? target.comp.name.range
          : target.name.range;
      return makeHover(formatComponentDoc(compDef, sourceLabel), range);
    }

    case 'def_column': {
      const compName = target.decl.name?.value;
      if (!compName) {
        return null;
      }
      const colDef = firstEntry.defs
        .get(compName)
        ?.columns.find(c => c.name === target.col.name.value);
      if (!colDef) {
        return null;
      }
      return makeHover(
        `**\`${compName}.${colDef.name}\`**: \`${formatColumnSignature(colDef)}\``,
        target.col.name.range
      );
    }

    case 'base_ref':
    case 'atom_name': {
      const atomName =
        target.kind === 'base_ref' ? target.base.value : target.name.value;
      const atom = firstEntry.composition?.atoms.find(a => a.name === atomName);
      const range =
        target.kind === 'base_ref' ? target.base.range : target.name.range;
      if (atom) {
        const lines = [`**Atom \`${atom.name}\`**`];
        if (atom.extends.length > 0) {
          lines.push(
            `Extends: ${atom.extends.map(b => `\`${b}\``).join(', ')}`
          );
        }
        const comps = Object.keys(atom.components);
        if (comps.length > 0) {
          lines.push(`Components: ${comps.map(c => `\`${c}\``).join(', ')}`);
        }
        return makeHover(lines.join('\n\n'), range);
      }
      return makeHover(`**Atom \`${atomName}\`**`, range);
    }

    case 'override_target':
    case 'entity_name': {
      const entityName = target.name.value;
      const entity = firstEntry.composition?.entities.find(
        e => e.name === entityName
      );
      if (entity) {
        const lines = [`**Entity \`${entity.name}\`**`];
        if (entity.extends.length > 0) {
          lines.push(
            `Extends: ${entity.extends.map(b => `\`${b}\``).join(', ')}`
          );
        }
        const comps = Object.keys(entity.components);
        if (comps.length > 0) {
          lines.push(`Components: ${comps.map(c => `\`${c}\``).join(', ')}`);
        }
        return makeHover(lines.join('\n\n'), target.name.range);
      }
      return makeHover(`**Entity \`${entityName}\`**`, target.name.range);
    }

    case 'reference': {
      const [entityName, compName, propName, ...restKeys] = target.ref.segments;
      if (!entityName) {
        return null;
      }
      if (!compName) {
        const entity = firstEntry.composition?.entities.find(
          e => e.name === entityName
        );
        const lines = [
          `**Reference \`${target.ref.path}\`** → Entity \`${entityName}\``
        ];
        if (entity) {
          lines.push(
            `Declared at \`${formatRelativeLocation(entity.location, firstEntry.configDir)}\``
          );
        }
        return makeHover(lines.join('\n\n'), target.ref.range);
      }

      type RefView = {
        configDir: string;
        entryLabel: string;
        history?: EDLContribution[];
        key: string;
        value: unknown;
      };
      const views: RefView[] = [];
      for (const entry of ctx.entries) {
        const entity = entry.composition?.entities.find(
          e => e.name === entityName
        );
        if (!entity || !Object.hasOwn(entity.components, compName)) {
          continue;
        }
        let val: unknown = entity.components[compName];
        if (propName !== undefined) {
          val = (val as Record<string, unknown>)[propName];
          for (const k of restKeys) {
            if (val && typeof val === 'object') {
              val = (val as Record<string, unknown>)[k];
            } else {
              val = undefined;
              break;
            }
          }
        }
        const history = propName
          ? entity.provenance[compName]?.[propName]?.history
          : entity.componentProvenance[compName]?.history;
        views.push({
          configDir: entry.configDir,
          entryLabel: entry.entryLabel,
          history,
          key: isReference(val) ? `ref:${val.path}` : stableJson(val),
          value: val
        });
      }

      if (views.length === 0) {
        return makeHover(
          `**Reference \`${target.ref.path}\`**`,
          target.ref.range
        );
      }
      const distinct = new Set(views.map(v => v.key));
      const lines = [`**Reference \`${target.ref.path}\`**`];
      if (distinct.size === 1) {
        const view = views[0]!;
        lines.push('', `Value: \`${formatDisplayValue(view.value)}\``);
        if (view.history && view.history.length > 0) {
          lines.push('', '**Provenance:**');
          for (let i = 0; i < view.history.length; i++) {
            lines.push(
              formatContributionLine(
                view.history[i]!,
                view.configDir,
                i === view.history.length - 1
              )
            );
          }
        }
      } else {
        lines.push('', 'Resolved value differs across entry points:');
        for (const view of views) {
          lines.push(
            '',
            `**Entry \`${view.entryLabel}\`**: \`${formatDisplayValue(view.value)}\``
          );
          for (let i = 0; i < (view.history?.length ?? 0); i++) {
            lines.push(
              formatContributionLine(
                view.history![i]!,
                view.configDir,
                i === view.history!.length - 1
              )
            );
          }
        }
      }
      return makeHover(lines.join('\n'), target.ref.range);
    }

    case 'include':
    case 'was_name':
      return null;
  }
};

const collectAllReferencesInValue = (
  value: TolerantValue | undefined,
  out: ReferenceValueNode[]
): void => {
  if (!value) {
    return;
  }
  if (value.kind === 'reference') {
    out.push(value);
    return;
  }
  if (value.kind === 'array') {
    for (const elem of value.elements) {
      collectAllReferencesInValue(elem.value, out);
    }
  } else if (value.kind === 'map') {
    for (const pair of value.pairs) {
      collectAllReferencesInValue(pair.value, out);
    }
  }
};

const referenceSegmentRange = (
  doc: TolerantDocument,
  ref: ReferenceValueNode,
  segmentIndex: number
): LspRange => {
  const lineStarts = computeLineStarts(doc.source);
  let start = ref.range.start.offset + 1; // after '$'
  for (let i = 0; i < segmentIndex && i < ref.segments.length; i++) {
    start += ref.segments[i]!.length + 1;
  }
  const segLen = ref.segments[segmentIndex]?.length ?? 0;
  const end = start + segLen;
  return {
    end: offsetToLspPosition(doc.source, end, lineStarts),
    start: offsetToLspPosition(doc.source, start, lineStarts)
  };
};

/** Resolves LSP `textDocument/references` across all reachable files. */
export const provideReferences = (
  edlWorkspace: EdlWorkspace,
  filePath: string,
  position: LspPosition,
  includeDeclaration: boolean
): LspLocation[] => {
  const abs = resolve(filePath);
  const doc = edlWorkspace.getTolerantDocument(abs);
  if (!doc) {
    return [];
  }
  const offset = lspPositionToOffset(doc.source, position);
  const target = findTargetAtOffset(doc, offset);
  if (!target) {
    return [];
  }

  const ctx = edlWorkspace.resolveContext(abs);
  const allDocs = new Map<string, TolerantDocument>();
  for (const entry of ctx.entries) {
    for (const [docPath, d] of entry.reachableDocs) {
      allDocs.set(docPath, d);
    }
  }

  const results: LspLocation[] = [];

  const collectRefs = (
    visitor: (
      docPath: string,
      d: TolerantDocument,
      ref: ReferenceValueNode
    ) => void
  ) => {
    for (const [docPath, d] of allDocs) {
      for (const decl of d.declarations) {
        if (
          decl.kind !== 'atom' &&
          decl.kind !== 'entity' &&
          decl.kind !== 'override'
        ) {
          continue;
        }
        for (const comp of decl.components) {
          for (const prop of comp.properties) {
            const refs: ReferenceValueNode[] = [];
            collectAllReferencesInValue(prop.value, refs);
            for (const ref of refs) {
              visitor(docPath, d, ref);
            }
          }
        }
      }
    }
  };

  if (target.kind === 'atom_name' || target.kind === 'base_ref') {
    const atomName =
      target.kind === 'atom_name' ? target.name.value : target.base.value;
    for (const [docPath, d] of allDocs) {
      for (const decl of d.declarations) {
        if (decl.kind === 'atom' && decl.name?.value === atomName) {
          if (includeDeclaration) {
            results.push(makeDocLocation(docPath, d, decl.name.range));
          }
        }
        if (
          decl.kind === 'atom' ||
          decl.kind === 'entity' ||
          decl.kind === 'override'
        ) {
          for (const base of decl.bases?.bases ?? []) {
            if (base.value === atomName) {
              results.push(makeDocLocation(docPath, d, base.range));
            }
          }
        }
      }
    }
    return dedupeLocations(results);
  }

  if (
    target.kind === 'entity_name' ||
    target.kind === 'override_target' ||
    (target.kind === 'reference' && target.segmentIndex === 0)
  ) {
    const entityName =
      target.kind === 'reference' ? target.ref.segments[0] : target.name.value;
    if (!entityName) {
      return [];
    }
    for (const [docPath, d] of allDocs) {
      for (const decl of d.declarations) {
        if (decl.kind === 'entity' && decl.name?.value === entityName) {
          if (includeDeclaration) {
            results.push(makeDocLocation(docPath, d, decl.name.range));
          }
        } else if (
          decl.kind === 'override' &&
          decl.name?.value === entityName
        ) {
          results.push(makeDocLocation(docPath, d, decl.name.range));
        }
      }
    }
    collectRefs((docPath, d, ref) => {
      if (ref.segments[0] === entityName) {
        results.push({
          range: referenceSegmentRange(d, ref, 0),
          uri: filePathToUri(docPath)
        });
      }
    });
    return dedupeLocations(results);
  }

  if (
    target.kind === 'component_name' ||
    target.kind === 'def_name' ||
    (target.kind === 'reference' && target.segmentIndex === 1)
  ) {
    const compName =
      target.kind === 'component_name'
        ? target.comp.name.value
        : target.kind === 'def_name'
          ? target.name.value
          : target.ref.segments[1];
    if (!compName) {
      return [];
    }
    for (const [docPath, d] of allDocs) {
      for (const decl of d.declarations) {
        if (decl.kind === 'def' && decl.name?.value === compName) {
          if (includeDeclaration) {
            results.push(makeDocLocation(docPath, d, decl.name.range));
          }
        } else if (
          decl.kind === 'atom' ||
          decl.kind === 'entity' ||
          decl.kind === 'override'
        ) {
          for (const comp of decl.components) {
            if (comp.name.value === compName) {
              results.push(makeDocLocation(docPath, d, comp.name.range));
            }
          }
        }
      }
    }
    collectRefs((docPath, d, ref) => {
      if (ref.segments[1] === compName) {
        results.push({
          range: referenceSegmentRange(d, ref, 1),
          uri: filePathToUri(docPath)
        });
      }
    });
    return dedupeLocations(results);
  }

  if (
    target.kind === 'property' ||
    target.kind === 'def_column' ||
    (target.kind === 'reference' && target.segmentIndex >= 2)
  ) {
    const compName =
      target.kind === 'property'
        ? target.comp.name.value
        : target.kind === 'def_column'
          ? target.decl.name?.value
          : target.ref.segments[1];
    const propName =
      target.kind === 'property'
        ? target.prop.name.value
        : target.kind === 'def_column'
          ? target.col.name.value
          : target.ref.segments[2];
    if (!compName || !propName) {
      return [];
    }
    for (const [docPath, d] of allDocs) {
      for (const decl of d.declarations) {
        if (decl.kind === 'def' && decl.name?.value === compName) {
          if (includeDeclaration) {
            const col = decl.columns.find(c => c.name.value === propName);
            if (col) {
              results.push(makeDocLocation(docPath, d, col.name.range));
            }
          }
        } else if (
          decl.kind === 'atom' ||
          decl.kind === 'entity' ||
          decl.kind === 'override'
        ) {
          for (const comp of decl.components) {
            if (comp.name.value !== compName) {
              continue;
            }
            for (const prop of comp.properties) {
              if (prop.name.value === propName) {
                results.push(makeDocLocation(docPath, d, prop.name.range));
              }
            }
          }
        }
      }
    }
    collectRefs((docPath, d, ref) => {
      if (ref.segments[1] === compName && ref.segments[2] === propName) {
        results.push({
          range: referenceSegmentRange(d, ref, 2),
          uri: filePathToUri(docPath)
        });
      }
    });
    return dedupeLocations(results);
  }

  return [];
};

const collectSymbolsFromDocs = (
  entries: readonly EntryContext[]
): {
  atomEntries: Map<string, string[]>;
  atoms: Set<string>;
  defEntries: Map<string, string[]>;
  defs: Map<string, Component>;
  entities: Set<string>;
  entityComponents: Map<string, Map<string, Set<string>>>;
  entityEntries: Map<string, string[]>;
} => {
  const atoms = new Set<string>();
  const entities = new Set<string>();
  const defs = new Map<string, Component>();
  const entityComponents = new Map<string, Map<string, Set<string>>>();
  const atomEntries = new Map<string, string[]>();
  const entityEntries = new Map<string, string[]>();
  const defEntries = new Map<string, string[]>();

  const recordEntry = (
    map: Map<string, string[]>,
    key: string,
    label: string
  ) => {
    const list = map.get(key);
    if (!list) {
      map.set(key, [label]);
    } else if (!list.includes(label)) {
      list.push(label);
    }
  };

  const recordEntityComp = (
    entityName: string,
    comp: string,
    prop?: string
  ) => {
    let compMap = entityComponents.get(entityName);
    if (!compMap) {
      compMap = new Map();
      entityComponents.set(entityName, compMap);
    }
    let propSet = compMap.get(comp);
    if (!propSet) {
      propSet = new Set();
      compMap.set(comp, propSet);
    }
    if (prop) {
      propSet.add(prop);
    }
  };

  for (const entry of entries) {
    for (const [name, def] of entry.defs) {
      defs.set(name, def);
      recordEntry(defEntries, name, entry.entryLabel);
    }
    if (entry.composition) {
      for (const atom of entry.composition.atoms) {
        atoms.add(atom.name);
        recordEntry(atomEntries, atom.name, entry.entryLabel);
      }
      for (const entity of entry.composition.entities) {
        if (!entity.name) {
          continue;
        }
        entities.add(entity.name);
        recordEntry(entityEntries, entity.name, entry.entryLabel);
        for (const [compName, fields] of Object.entries(entity.components)) {
          recordEntityComp(entity.name, compName);
          for (const propName of Object.keys(fields)) {
            recordEntityComp(entity.name, compName, propName);
          }
        }
      }
    }
    for (const doc of entry.reachableDocs.values()) {
      for (const decl of doc.declarations) {
        if (decl.kind === 'atom' && decl.name) {
          atoms.add(decl.name.value);
          recordEntry(atomEntries, decl.name.value, entry.entryLabel);
        } else if (decl.kind === 'entity' && decl.name) {
          entities.add(decl.name.value);
          recordEntry(entityEntries, decl.name.value, entry.entryLabel);
          for (const comp of decl.components) {
            recordEntityComp(decl.name.value, comp.name.value);
            for (const prop of comp.properties) {
              recordEntityComp(
                decl.name.value,
                comp.name.value,
                prop.name.value
              );
            }
          }
        } else if (decl.kind === 'override' && decl.name) {
          for (const comp of decl.components) {
            recordEntityComp(decl.name.value, comp.name.value);
            for (const prop of comp.properties) {
              recordEntityComp(
                decl.name.value,
                comp.name.value,
                prop.name.value
              );
            }
          }
        }
      }
    }
  }

  return {
    atomEntries,
    atoms,
    defEntries,
    defs,
    entities,
    entityComponents,
    entityEntries
  };
};

const rankCompletionItem = (
  item: LspCompletionItem,
  applicableEntries: readonly string[] | undefined,
  totalEntries: number
): LspCompletionItem => {
  if (totalEntries <= 1 || !applicableEntries) {
    return item;
  }
  const inAll = applicableEntries.length >= totalEntries;
  const sortText = `${inAll ? '0' : '1'}_${item.label}`;
  if (inAll) {
    return { ...item, sortText };
  }
  const suffix = `(${applicableEntries.join(', ')})`;
  const detail = item.detail ? `${item.detail} ${suffix}` : suffix;
  return { ...item, detail, sortText };
};

const sortRankedItems = (items: LspCompletionItem[]): LspCompletionItem[] =>
  items.sort((a, b) =>
    compareCodePoints(a.sortText ?? a.label, b.sortText ?? b.label)
  );

const listIncludeEntriesInDir = (
  dir: string
): { isDir: boolean; name: string }[] => {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter(
        e =>
          (e.isDirectory() &&
            !e.name.startsWith('.') &&
            e.name !== 'node_modules') ||
          (e.isFile() && e.name.endsWith('.edl'))
      )
      .map(e => ({ isDir: e.isDirectory(), name: e.name }))
      .sort((a, b) => compareCodePoints(a.name, b.name));
  } catch {
    return [];
  }
};

/** Resolves LSP `textDocument/completion` using the tolerant parser (works on broken files). */
export const provideCompletion = (
  edlWorkspace: EdlWorkspace,
  filePath: string,
  position: LspPosition
): LspCompletionItem[] => {
  const abs = resolve(filePath);
  const doc = edlWorkspace.getTolerantDocument(abs);
  if (!doc) {
    return [];
  }
  const lineStarts = computeLineStarts(doc.source);
  const offset = lspPositionToOffset(doc.source, position, lineStarts);
  const lineStart =
    lineStarts[Math.min(position.line, lineStarts.length - 1)] ?? 0;
  const linePrefix = doc.source.slice(lineStart, offset);

  const ctx = edlWorkspace.resolveContext(abs);
  const totalEntries = ctx.entries.length;
  const {
    atomEntries,
    atoms,
    defEntries,
    defs,
    entities,
    entityComponents,
    entityEntries
  } = collectSymbolsFromDocs(ctx.entries);
  const firstEntry = ctx.entries[0];

  // 1. Inside an `include "..."` string.
  const includeMatch = /^\s*include\s+["']([^"']*)$/.exec(linePrefix);
  if (includeMatch) {
    const typed = includeMatch[1]!;
    const replaceRange: LspRange = {
      end: position,
      start: offsetToLspPosition(doc.source, offset - typed.length, lineStarts)
    };
    const items: LspCompletionItem[] = [];
    const colon = typed.indexOf(':');
    if (colon > 1) {
      const rootName = typed.slice(0, colon);
      const rootDir = firstEntry?.roots[rootName];
      const afterColon = typed.slice(colon + 1);
      const slash = afterColon.lastIndexOf('/');
      const subDir = slash === -1 ? '' : afterColon.slice(0, slash + 1);
      if (rootDir) {
        const targetDir = resolve(rootDir, subDir);
        for (const entry of listIncludeEntriesInDir(targetDir)) {
          const text = `${rootName}:${subDir}${entry.name}${entry.isDir ? '/' : ''}`;
          items.push({
            detail: entry.isDir ? 'Directory' : 'EDL file',
            kind: entry.isDir
              ? LSP_COMPLETION_ITEM_KIND.MODULE
              : LSP_COMPLETION_ITEM_KIND.FILE,
            label: text,
            textEdit: { newText: text, range: replaceRange }
          });
        }
      }
    } else {
      const slash = typed.lastIndexOf('/');
      const subDir = slash === -1 ? '' : typed.slice(0, slash + 1);
      if (subDir === '') {
        for (const rootName of Object.keys(firstEntry?.roots ?? {}).sort(
          compareCodePoints
        )) {
          const text = `${rootName}:`;
          items.push({
            detail: 'Include root',
            kind: LSP_COMPLETION_ITEM_KIND.MODULE,
            label: text,
            textEdit: { newText: text, range: replaceRange }
          });
        }
      }
      const targetDir = resolve(dirname(abs), subDir);
      for (const entry of listIncludeEntriesInDir(targetDir)) {
        if (!entry.isDir && resolve(targetDir, entry.name) === abs) {
          continue;
        }
        const text = `${subDir}${entry.name}${entry.isDir ? '/' : ''}`;
        items.push({
          detail: entry.isDir ? 'Directory' : 'EDL file',
          kind: entry.isDir
            ? LSP_COMPLETION_ITEM_KIND.MODULE
            : LSP_COMPLETION_ITEM_KIND.FILE,
          label: text,
          textEdit: { newText: text, range: replaceRange }
        });
      }
    }
    return items;
  }

  // 2. Inside a `$entity[.comp[.prop]]` Reference.
  const refMatch = /\$([\w.]*)$/.exec(linePrefix);
  if (refMatch) {
    const pathText = refMatch[1]!;
    const parts = pathText.split('.');
    if (parts.length === 1) {
      const dollarStart = offset - pathText.length - 1;
      const replaceRange: LspRange = {
        end: position,
        start: offsetToLspPosition(doc.source, dollarStart, lineStarts)
      };
      return sortRankedItems(
        [...entities].sort(compareCodePoints).map(name =>
          rankCompletionItem(
            {
              detail: 'Entity reference',
              filterText: `$${name}`,
              kind: LSP_COMPLETION_ITEM_KIND.REFERENCE,
              label: `$${name}`,
              textEdit: { newText: `$${name}`, range: replaceRange }
            },
            entityEntries.get(name),
            totalEntries
          )
        )
      );
    }
    const lastSeg = parts.at(-1) ?? '';
    const segReplaceRange: LspRange = {
      end: position,
      start: offsetToLspPosition(
        doc.source,
        offset - lastSeg.length,
        lineStarts
      )
    };
    if (parts.length === 2) {
      const entityName = parts[0]!;
      const comps = entityComponents.get(entityName);
      const names = comps
        ? [...comps.keys()].sort(compareCodePoints)
        : [...defs.keys()].sort(compareCodePoints);
      return names.map(name => ({
        detail: `Component on $${entityName}`,
        kind: LSP_COMPLETION_ITEM_KIND.STRUCT,
        label: name,
        textEdit: { newText: name, range: segReplaceRange }
      }));
    }
    if (parts.length === 3) {
      const entityName = parts[0]!;
      const compName = parts[1]!;
      const propNames = new Set<string>(
        entityComponents.get(entityName)?.get(compName) ?? []
      );
      for (const col of defs.get(compName)?.columns ?? []) {
        propNames.add(col.name);
      }
      return [...propNames].sort(compareCodePoints).map(name => ({
        detail: `Property on $${entityName}.${compName}`,
        kind: LSP_COMPLETION_ITEM_KIND.PROPERTY,
        label: name,
        textEdit: { newText: name, range: segReplaceRange }
      }));
    }
  }

  // Find enclosing tolerant declaration (if any).
  const enclosingDecl = doc.declarations.find(d =>
    offsetInRange(offset, d.range)
  );
  // If cursor is on an unclosed block at end of file or just inside `{ ... }`,
  // `offsetInRange` covers it because the tolerant parser extends unclosed blocks to EOF.
  if (!enclosingDecl) {
    // Check header completions on the current line.
    if (/^\s*override\s+\w*$/.test(linePrefix)) {
      return sortRankedItems(
        [...entities].sort(compareCodePoints).map(name =>
          rankCompletionItem(
            {
              detail: 'Entity',
              kind: LSP_COMPLETION_ITEM_KIND.CLASS,
              label: name
            },
            entityEntries.get(name),
            totalEntries
          )
        )
      );
    }
    if (
      /^\s*(?:atom|entity)\s+(?:[A-Z_a-z]\w*|"[^"]*"|'[^']*')?\s*:\s*[\s\w]*$/.test(
        linePrefix
      )
    ) {
      return sortRankedItems(
        [...atoms].sort(compareCodePoints).map(name =>
          rankCompletionItem(
            {
              detail: 'Atom',
              kind: LSP_COMPLETION_ITEM_KIND.CLASS,
              label: name
            },
            atomEntries.get(name),
            totalEntries
          )
        )
      );
    }
    return ['include', 'def', 'atom', 'entity', 'override'].map(kw => ({
      detail: 'EDL declaration',
      kind: LSP_COMPLETION_ITEM_KIND.KEYWORD,
      label: kw
    }));
  }

  // 3. Inside a `def` block.
  if (enclosingDecl.kind === 'def') {
    const insideBraces =
      enclosingDecl.openBraceRange &&
      offset >= enclosingDecl.openBraceRange.end.offset &&
      (!enclosingDecl.closeBraceRange ||
        offset <= enclosingDecl.closeBraceRange.start.offset);
    if (insideBraces) {
      // After `name: type ...` → flags
      if (/^\s*[A-Z_a-z]\w*\s*:\s*[A-Z_a-z]\w*\s+/.test(linePrefix)) {
        return ['not null', 'null', 'is_unique', 'default'].map(flag => ({
          detail: 'Column option',
          kind: LSP_COMPLETION_ITEM_KIND.KEYWORD,
          label: flag
        }));
      }
      // After `name:` → column types
      if (/^\s*[A-Z_a-z]\w*\s*:\s*[A-Z_a-z]*$/.test(linePrefix)) {
        return [...COLUMN_TYPES].map(type => ({
          detail: 'Column type',
          kind: LSP_COMPLETION_ITEM_KIND.TYPE_PARAMETER,
          label: type
        }));
      }
    }
    return [];
  }

  if (enclosingDecl.kind === 'include' || enclosingDecl.kind === 'error') {
    return [];
  }

  // 4. Header of `atom` / `entity` / `override` before `{`.
  const beforeBody =
    !enclosingDecl.openBraceRange ||
    offset < enclosingDecl.openBraceRange.end.offset;
  if (beforeBody) {
    if (enclosingDecl.kind === 'override') {
      return sortRankedItems(
        [...entities].sort(compareCodePoints).map(name =>
          rankCompletionItem(
            {
              detail: 'Entity',
              kind: LSP_COMPLETION_ITEM_KIND.CLASS,
              label: name
            },
            entityEntries.get(name),
            totalEntries
          )
        )
      );
    }
    if (
      enclosingDecl.bases &&
      offset >= enclosingDecl.bases.colonRange.end.offset
    ) {
      const selfName =
        enclosingDecl.kind === 'atom' ? enclosingDecl.name?.value : undefined;
      return sortRankedItems(
        [...atoms]
          .filter(a => a !== selfName)
          .sort(compareCodePoints)
          .map(name =>
            rankCompletionItem(
              {
                detail: 'Atom',
                kind: LSP_COMPLETION_ITEM_KIND.CLASS,
                label: name
              },
              atomEntries.get(name),
              totalEntries
            )
          )
      );
    }
    return [];
  }

  // 5. Inside a `ComponentNode` body `{ ... }`.
  const enclosingComp = enclosingDecl.components.find(
    c =>
      c.openBraceRange &&
      offset >= c.openBraceRange.end.offset &&
      (!c.closeBraceRange || offset <= c.closeBraceRange.start.offset)
  );
  if (enclosingComp) {
    const compDef = defs.get(enclosingComp.name.value);
    let lastProp: PropertyNode | undefined;
    for (const p of enclosingComp.properties) {
      if (p.range.start.offset <= offset) {
        lastProp = p;
      }
    }
    // Cursor is in value position only when after `prop:` and not past a completed value.
    const inValuePosition =
      lastProp?.colonRange !== undefined &&
      offset >= lastProp.colonRange.end.offset &&
      (lastProp.value === undefined ||
        offset <= lastProp.value.range.end.offset);
    const propName = inValuePosition ? lastProp?.name.value : undefined;

    if (inValuePosition && propName && compDef) {
      const col = compDef.columns.find(c => c.name === propName);
      if (col) {
        const items: LspCompletionItem[] = [];
        if (col.type === 'boolean') {
          items.push(
            { kind: LSP_COMPLETION_ITEM_KIND.VALUE, label: 'true' },
            { kind: LSP_COMPLETION_ITEM_KIND.VALUE, label: 'false' }
          );
        } else if (col.type === 'eid') {
          for (const name of [...entities].sort(compareCodePoints)) {
            items.push({
              detail: 'Entity reference',
              kind: LSP_COMPLETION_ITEM_KIND.REFERENCE,
              label: `$${name}`
            });
          }
        }
        if (col.optional) {
          items.push({ kind: LSP_COMPLETION_ITEM_KIND.VALUE, label: 'null' });
        }
        return items;
      }
    }

    // Property key position inside component block.
    if (compDef) {
      const existingProps = new Set(
        enclosingComp.properties
          .filter(p => !offsetInRange(offset, p.name.range))
          .map(p => p.name.value)
      );
      return compDef.columns
        .filter(col => !existingProps.has(col.name))
        .map(col => ({
          detail: formatColumnSignature(col),
          kind: LSP_COMPLETION_ITEM_KIND.PROPERTY,
          label: col.name
        }));
    }
    return [];
  }

  // 6. Inside block body `{ ... }` outside any component → suggest Component names.
  const existingComps = new Set(
    enclosingDecl.components
      .filter(c => !offsetInRange(offset, c.name.range))
      .map(c => c.name.value)
  );
  return sortRankedItems(
    [...defs.values()]
      .filter(c => !existingComps.has(c.name))
      .sort((a, b) => compareCodePoints(a.name, b.name))
      .map(c =>
        rankCompletionItem(
          {
            detail:
              c.columns.length === 0
                ? 'Tag component'
                : `Component (${c.columns.map(col => col.name).join(', ')})`,
            kind: LSP_COMPLETION_ITEM_KIND.STRUCT,
            label: c.name
          },
          defEntries.get(c.name),
          totalEntries
        )
      )
  );
};

const clampSelectionRange = (
  range: LspRange,
  selectionRange: LspRange
): LspRange => {
  const startBefore =
    selectionRange.start.line < range.start.line ||
    (selectionRange.start.line === range.start.line &&
      selectionRange.start.character < range.start.character);
  const endAfter =
    selectionRange.end.line > range.end.line ||
    (selectionRange.end.line === range.end.line &&
      selectionRange.end.character > range.end.character);
  return startBefore || endAfter ? range : selectionRange;
};

/** Builds hierarchical LSP `textDocument/documentSymbol` outline from the tolerant AST. */
export const provideDocumentSymbols = (
  doc: TolerantDocument
): LspDocumentSymbol[] => {
  const lineStarts = computeLineStarts(doc.source);
  const toRange = (r: SourceRange): LspRange =>
    sourceRangeToLspRange(doc.source, r, lineStarts);

  const symbols: LspDocumentSymbol[] = [];

  for (const decl of doc.declarations) {
    if (decl.kind === 'error') {
      continue;
    }
    const range = toRange(decl.range);
    if (decl.kind === 'include') {
      const sel = toRange(decl.path?.range ?? decl.keywordRange);
      symbols.push({
        kind: LSP_SYMBOL_KIND.FILE,
        name: decl.path ? `include "${decl.path.value}"` : 'include',
        range,
        selectionRange: clampSelectionRange(range, sel)
      });
      continue;
    }
    if (decl.kind === 'def') {
      const sel = toRange(decl.name?.range ?? decl.keywordRange);
      const children: LspDocumentSymbol[] = decl.columns.map(col => {
        const colRange = toRange(col.range);
        const colSel = toRange(col.name.range);
        return {
          detail: col.type?.value,
          kind: LSP_SYMBOL_KIND.FIELD,
          name: col.name.value,
          range: colRange,
          selectionRange: clampSelectionRange(colRange, colSel)
        };
      });
      symbols.push({
        children,
        detail: 'def',
        kind: LSP_SYMBOL_KIND.STRUCT,
        name: decl.name?.value ?? '<unnamed def>',
        range,
        selectionRange: clampSelectionRange(range, sel)
      });
      continue;
    }

    // atom | entity | override
    const sel = toRange(decl.name?.range ?? decl.keywordRange);
    const kind =
      decl.kind === 'atom'
        ? LSP_SYMBOL_KIND.CLASS
        : decl.kind === 'override'
          ? LSP_SYMBOL_KIND.NAMESPACE
          : LSP_SYMBOL_KIND.OBJECT;
    const baseText =
      decl.bases && decl.bases.bases.length > 0
        ? `: ${decl.bases.bases.map(b => b.value).join(' ')}`
        : undefined;
    const detail = baseText ? `${decl.kind} ${baseText}` : decl.kind;
    const name = decl.name?.value ?? `<anonymous ${decl.kind}>`;

    const children: LspDocumentSymbol[] = decl.components.map(comp => {
      const compRange = toRange(comp.range);
      const compSel = toRange(comp.name.range);
      const propChildren: LspDocumentSymbol[] = comp.properties.map(prop => {
        const propRange = toRange(prop.range);
        const propSel = toRange(prop.name.range);
        return {
          kind: LSP_SYMBOL_KIND.PROPERTY,
          name: prop.name.value,
          range: propRange,
          selectionRange: clampSelectionRange(propRange, propSel)
        };
      });
      return {
        children: propChildren,
        kind: LSP_SYMBOL_KIND.OBJECT,
        name: comp.name.value,
        range: compRange,
        selectionRange: clampSelectionRange(compRange, compSel)
      };
    });

    symbols.push({
      children,
      detail,
      kind,
      name,
      range,
      selectionRange: clampSelectionRange(range, sel)
    });
  }

  return symbols;
};

/** Formats an EDL document for LSP `textDocument/formatting`, returning no edits for unchanged text, syntax errors or failed verification. */
export const provideFormatting = (
  text: string,
  filePath: string
): LspTextEdit[] => {
  const result = formatEDL(text, filePath);
  if (!result.ok || !result.changed) {
    return [];
  }
  return [
    {
      newText: result.formatted,
      range: fullDocumentRange(text)
    }
  ];
};
