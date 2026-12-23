import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';

import { composeEDL, type EDLComposition } from '@odgn/ecs/edl';
import { compareCodePoints, defineFromEDL } from '@odgn/ecs/internal/edl';
import {
  COLUMN_TYPES,
  column,
  component,
  parseCatalogue,
  type ColumnType,
  type Component
} from '@odgn/ecs/store';

import { checkEntry } from '../check';
import { CONFIG_FILENAME, findConfig, parseConfig } from '../config';
import { parseTolerant, type TolerantDocument } from '../tolerant-parser';
import type { CheckDiagnostic, CheckEntryResult, LoadedConfig } from '../types';
import {
  computeLineStarts,
  edlLocationToLspRange,
  filePathToUri,
  lspPositionToOffset,
  offsetToLspPosition,
  uriToFilePath
} from './positions';
import {
  LSP_DIAGNOSTIC_SEVERITY,
  type LspContentChangeEvent,
  type LspDiagnostic,
  type LspDiagnosticRelatedInformation,
  type LspLocation,
  type LspRange
} from './protocol';

export type OpenDocument = {
  path: string;
  text: string;
  uri: string;
  version: number;
};

export type EntryContext = {
  catalogue?: Component[];
  cataloguePath?: string;
  catalogueText?: string;
  checkResult: CheckEntryResult;
  composition?: EDLComposition;
  configDir: string;
  configPath?: string;
  defs: Map<string, Component>;
  entryLabel: string;
  entryPath: string;
  reachableDocs: Map<string, TolerantDocument>;
  roots: Record<string, string>;
};

export type FileWorkspaceContext = {
  entries: EntryContext[];
  filePath: string;
  nearestConfig?: LoadedConfig;
  standalone: boolean;
};

const SKIP_DIRS = new Set(['.git', '_build', 'deps', 'dist', 'node_modules']);

const isFile = (filePath: string): boolean => {
  try {
    return statSync(filePath).isFile();
  } catch {
    return false;
  }
};

const isDirectory = (dirPath: string): boolean => {
  try {
    return statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
};

/** Resolves an EDL `include` target path against `fromFile` and configured roots. */
export const resolveIncludePath = (
  include: string,
  fromFile: string,
  roots: Readonly<Record<string, string>>
): string | undefined => {
  const colon = include.indexOf(':');
  // A one-letter prefix is a Windows drive letter, not a named root.
  if (colon > 1) {
    const root = include.slice(0, colon);
    const dir = roots[root];
    if (dir === undefined) {
      return undefined;
    }
    return resolve(dir, include.slice(colon + 1));
  }
  if (isAbsolute(include)) {
    return resolve(include);
  }
  return resolve(dirname(fromFile), include);
};

const applyContentChange = (
  text: string,
  change: LspContentChangeEvent
): string => {
  if (!change.range) {
    return change.text;
  }
  const lineStarts = computeLineStarts(text);
  const start = lspPositionToOffset(text, change.range.start, lineStarts);
  const end = lspPositionToOffset(text, change.range.end, lineStarts);
  return `${text.slice(0, start)}${change.text}${text.slice(end)}`;
};

/**
 * Minimal offset-preserving JSON node tree used to locate Component and Column
 * definitions inside a Component catalogue (`components.json`).
 */
type JsonNode =
  | { end: number; items: JsonNode[]; kind: 'array'; start: number }
  | {
      end: number;
      kind: 'object';
      properties: {
        key: string;
        keyEnd: number;
        keyStart: number;
        value: JsonNode;
      }[];
      start: number;
    }
  | {
      end: number;
      kind: 'primitive';
      start: number;
      value: boolean | null | number;
    }
  | { end: number; kind: 'string'; start: number; value: string };

const parseJsonWithOffsets = (text: string): JsonNode | undefined => {
  let pos = 0;
  const len = text.length;

  const skipWs = () => {
    while (pos < len) {
      const ch = text.charCodeAt(pos);
      if (ch === 0x20 || ch === 0x09 || ch === 0x0a || ch === 0x0d) {
        pos++;
      } else {
        break;
      }
    }
  };

  const parseString = ():
    | { end: number; kind: 'string'; start: number; value: string }
    | undefined => {
    if (text.charCodeAt(pos) !== 0x22) {
      return undefined;
    }
    const start = pos;
    pos++;
    while (pos < len) {
      const ch = text.charCodeAt(pos);
      if (ch === 0x5c) {
        pos += 2;
      } else if (ch === 0x22) {
        pos++;
        try {
          const value = JSON.parse(text.slice(start, pos)) as string;
          return { end: pos, kind: 'string', start, value };
        } catch {
          return undefined;
        }
      } else {
        pos++;
      }
    }
    return undefined;
  };

  const parseValue = (): JsonNode | undefined => {
    skipWs();
    if (pos >= len) {
      return undefined;
    }
    const ch = text.charCodeAt(pos);
    if (ch === 0x22) {
      return parseString();
    }
    if (ch === 0x7b) {
      const start = pos++;
      const properties: {
        key: string;
        keyEnd: number;
        keyStart: number;
        value: JsonNode;
      }[] = [];
      skipWs();
      if (pos < len && text.charCodeAt(pos) === 0x7d) {
        pos++;
        return { end: pos, kind: 'object', properties, start };
      }
      while (pos < len) {
        skipWs();
        const keyNode = parseString();
        if (!keyNode) {
          return undefined;
        }
        skipWs();
        if (text.charCodeAt(pos) !== 0x3a) {
          return undefined;
        }
        pos++;
        const value = parseValue();
        if (!value) {
          return undefined;
        }
        properties.push({
          key: keyNode.value,
          keyEnd: keyNode.end,
          keyStart: keyNode.start,
          value
        });
        skipWs();
        const next = text.charCodeAt(pos);
        if (next === 0x2c) {
          pos++;
        } else if (next === 0x7d) {
          pos++;
          return { end: pos, kind: 'object', properties, start };
        } else {
          return undefined;
        }
      }
      return undefined;
    }
    if (ch === 0x5b) {
      const start = pos++;
      const items: JsonNode[] = [];
      skipWs();
      if (pos < len && text.charCodeAt(pos) === 0x5d) {
        pos++;
        return { end: pos, items, kind: 'array', start };
      }
      while (pos < len) {
        const item = parseValue();
        if (!item) {
          return undefined;
        }
        items.push(item);
        skipWs();
        const next = text.charCodeAt(pos);
        if (next === 0x2c) {
          pos++;
        } else if (next === 0x5d) {
          pos++;
          return { end: pos, items, kind: 'array', start };
        } else {
          return undefined;
        }
      }
      return undefined;
    }
    const start = pos;
    while (pos < len) {
      const c = text.charCodeAt(pos);
      if (
        c === 0x20 ||
        c === 0x09 ||
        c === 0x0a ||
        c === 0x0d ||
        c === 0x2c ||
        c === 0x5d ||
        c === 0x7d
      ) {
        break;
      }
      pos++;
    }
    const raw = text.slice(start, pos);
    try {
      const value = JSON.parse(raw) as boolean | null | number;
      return { end: pos, kind: 'primitive', start, value };
    } catch {
      return undefined;
    }
  };

  return parseValue();
};

const findObjectProperty = (
  node: JsonNode | undefined,
  key: string
): JsonNode | undefined => {
  if (!node || node.kind !== 'object') {
    return undefined;
  }
  return node.properties.find(p => p.key === key)?.value;
};

/**
 * Finds the exact LSP `LspLocation` for a Component (or one of its Columns)
 * inside a Component catalogue JSON file (`components.json`).
 */
export const locateCatalogueTarget = (
  cataloguePath: string,
  catalogueText: string,
  componentName: string,
  columnName?: string
): LspLocation | undefined => {
  const root = parseJsonWithOffsets(catalogueText);
  const components = findObjectProperty(root, 'components');
  if (!components || components.kind !== 'array') {
    return undefined;
  }
  const lineStarts = computeLineStarts(catalogueText);
  const toLocation = (start: number, end: number): LspLocation => ({
    range: {
      end: offsetToLspPosition(catalogueText, end, lineStarts),
      start: offsetToLspPosition(catalogueText, start, lineStarts)
    },
    uri: filePathToUri(cataloguePath)
  });

  for (const compNode of components.items) {
    const nameNode = findObjectProperty(compNode, 'name');
    if (nameNode?.kind !== 'string' || nameNode.value !== componentName) {
      continue;
    }
    if (!columnName) {
      // Highlight the string content inside quotes when possible.
      const start = Math.min(nameNode.start + 1, nameNode.end);
      const end = Math.max(start, nameNode.end - 1);
      return toLocation(start, end);
    }
    const columnsNode = findObjectProperty(compNode, 'columns');
    if (columnsNode?.kind === 'array') {
      for (const colNode of columnsNode.items) {
        const colNameNode = findObjectProperty(colNode, 'name');
        if (
          colNameNode?.kind === 'string' &&
          colNameNode.value === columnName
        ) {
          const start = Math.min(colNameNode.start + 1, colNameNode.end);
          const end = Math.max(start, colNameNode.end - 1);
          return toLocation(start, end);
        }
      }
    }
    // Component exists in catalogue, column doesn't — fall back to component name.
    const start = Math.min(nameNode.start + 1, nameNode.end);
    const end = Math.max(start, nameNode.end - 1);
    return toLocation(start, end);
  }
  return undefined;
};

const findConfigsInDir = (rootDir: string, maxDepth = 4): string[] => {
  const found: string[] = [];
  const walk = (dir: string, depth: number) => {
    if (depth > maxDepth || !isDirectory(dir)) {
      return;
    }
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    const sorted = [...entries].sort((a, b) =>
      compareCodePoints(a.name, b.name)
    );
    for (const entry of sorted) {
      const full = join(dir, entry.name);
      if (entry.isFile() && entry.name === CONFIG_FILENAME) {
        found.push(resolve(full));
      } else if (entry.isDirectory() && !SKIP_DIRS.has(entry.name)) {
        walk(full, depth + 1);
      }
    }
  };
  walk(resolve(rootDir), 0);
  return found;
};

const labelEntryPath = (entryPath: string, baseDir: string): string => {
  const rel = relative(baseDir, entryPath);
  return rel && !rel.startsWith('..') ? rel : entryPath;
};

const firstLineRange = (text: string): LspRange => {
  const nl = text.indexOf('\n');
  const rawEnd = nl === -1 ? text.length : nl;
  const end =
    rawEnd > 0 && text.charCodeAt(rawEnd - 1) === 0x0d ? rawEnd - 1 : rawEnd;
  return {
    end: { character: end, line: 0 },
    start: { character: 0, line: 0 }
  };
};

/**
 * Manages open unsaved document buffers, workspace roots, `edl.json` discovery,
 * entry-point reachability, Composition snapshots, and merged diagnostics.
 */
export class EdlWorkspace {
  private readonly openDocs = new Map<string, OpenDocument>();
  private workspaceRoots: string[] = [];

  setWorkspaceRoots(roots: readonly string[]): void {
    const unique = new Set<string>();
    for (const root of roots) {
      if (root) {
        unique.add(resolve(root));
      }
    }
    this.workspaceRoots = [...unique];
  }

  getWorkspaceRoots(): readonly string[] {
    return this.workspaceRoots;
  }

  didOpen(
    uri: string,
    text: string,
    version: number
  ): OpenDocument | undefined {
    const filePath = uriToFilePath(uri);
    if (!filePath) {
      return undefined;
    }
    const doc: OpenDocument = { path: filePath, text, uri, version };
    this.openDocs.set(filePath, doc);
    return doc;
  }

  didChange(
    uri: string,
    version: number,
    changes: readonly LspContentChangeEvent[]
  ): OpenDocument | undefined {
    const filePath = uriToFilePath(uri);
    if (!filePath) {
      return undefined;
    }
    const existing = this.openDocs.get(filePath);
    let text = existing?.text ?? '';
    for (const change of changes) {
      text = applyContentChange(text, change);
    }
    const doc: OpenDocument = { path: filePath, text, uri, version };
    this.openDocs.set(filePath, doc);
    return doc;
  }

  didSave(uri: string, text?: string): OpenDocument | undefined {
    const filePath = uriToFilePath(uri);
    if (!filePath) {
      return undefined;
    }
    const existing = this.openDocs.get(filePath);
    if (!existing) {
      return undefined;
    }
    if (text !== undefined) {
      const updated: OpenDocument = { ...existing, text };
      this.openDocs.set(filePath, updated);
      return updated;
    }
    return existing;
  }

  didClose(uri: string): string | undefined {
    const filePath = uriToFilePath(uri);
    if (!filePath) {
      return undefined;
    }
    this.openDocs.delete(filePath);
    return filePath;
  }

  getOpenDocuments(): OpenDocument[] {
    return [...this.openDocs.values()];
  }

  getOpenDocument(filePath: string): OpenDocument | undefined {
    return this.openDocs.get(resolve(filePath));
  }

  /** Reads from an unsaved editor buffer first, falling back to disk. */
  readFile = (filePath: string): string => {
    const abs = resolve(filePath);
    const open = this.openDocs.get(abs);
    if (open !== undefined) {
      return open.text;
    }
    return readFileSync(abs, 'utf8');
  };

  /** Reads from an unsaved buffer or disk, returning `undefined` if unreadable. */
  tryReadFile(filePath: string): string | undefined {
    try {
      return this.readFile(filePath);
    } catch {
      return undefined;
    }
  }

  /** Parses `filePath` with the tolerant parser using unsaved buffers when open. */
  getTolerantDocument(filePath: string): TolerantDocument | undefined {
    const abs = resolve(filePath);
    const text = this.tryReadFile(abs);
    if (text === undefined) {
      return undefined;
    }
    return parseTolerant(text, abs);
  }

  /** Collects every file reachable from `entryPath` via tolerant `include` scanning. */
  collectReachableDocs(
    entryPath: string,
    roots: Readonly<Record<string, string>>
  ): Map<string, TolerantDocument> {
    const docs = new Map<string, TolerantDocument>();
    const visit = (filePath: string) => {
      const abs = resolve(filePath);
      if (docs.has(abs)) {
        return;
      }
      const text = this.tryReadFile(abs);
      if (text === undefined) {
        return;
      }
      const parsed = parseTolerant(text, abs);
      docs.set(abs, parsed);
      for (const decl of parsed.declarations) {
        if (decl.kind !== 'include' || !decl.path) {
          continue;
        }
        const target = resolveIncludePath(decl.path.value, abs, roots);
        if (target && !docs.has(target)) {
          visit(target);
        }
      }
    };
    visit(entryPath);
    return docs;
  }

  private tryLoadConfig(configPath: string): LoadedConfig | undefined {
    const text = this.tryReadFile(configPath);
    if (text === undefined) {
      return undefined;
    }
    try {
      return parseConfig(text, configPath);
    } catch {
      return undefined;
    }
  }

  private discoverConfigs(filePath: string): {
    configs: LoadedConfig[];
    nearestConfig?: LoadedConfig;
  } {
    const configPaths = new Set<string>();
    const nearestPath = findConfig(dirname(filePath));
    let nearestConfig: LoadedConfig | undefined;
    if (nearestPath) {
      configPaths.add(resolve(nearestPath));
      nearestConfig = this.tryLoadConfig(nearestPath);
    }
    for (const root of this.workspaceRoots) {
      for (const cfgPath of findConfigsInDir(root)) {
        configPaths.add(cfgPath);
      }
    }
    // Also check any open edl.json buffers directly.
    for (const open of this.openDocs.values()) {
      if (
        open.path.endsWith(`/${CONFIG_FILENAME}`) ||
        open.path.endsWith(`\\${CONFIG_FILENAME}`)
      ) {
        configPaths.add(open.path);
      }
    }

    const configs: LoadedConfig[] = [];
    for (const cfgPath of [...configPaths].sort(compareCodePoints)) {
      const cfg =
        nearestConfig && resolve(nearestConfig.path) === cfgPath
          ? nearestConfig
          : this.tryLoadConfig(cfgPath);
      if (cfg) {
        configs.push(cfg);
      }
    }
    return { configs, nearestConfig };
  }

  private loadCatalogue(cataloguePath: string | undefined): {
    components?: Component[];
    text?: string;
  } {
    if (!cataloguePath) {
      return {};
    }
    const text = this.tryReadFile(cataloguePath);
    if (text === undefined) {
      return {};
    }
    try {
      const parsed = parseCatalogue(text);
      return { components: parsed.components, text };
    } catch {
      return { text };
    }
  }

  private buildEntryContext(options: {
    cataloguePath?: string;
    configDir: string;
    configPath?: string;
    entryPath: string;
    reachableDocs: Map<string, TolerantDocument>;
    roots: Record<string, string>;
  }): EntryContext {
    const {
      cataloguePath,
      configDir,
      configPath,
      entryPath,
      reachableDocs,
      roots
    } = options;
    const { components: catalogue, text: catalogueText } =
      this.loadCatalogue(cataloguePath);
    const checkResult = checkEntry({
      catalogue,
      path: entryPath,
      readFile: this.readFile,
      roots
    });

    let composition: EDLComposition | undefined;
    const entryText = this.tryReadFile(entryPath);
    if (entryText !== undefined) {
      try {
        composition = composeEDL(entryText, {
          path: entryPath,
          readFile: this.readFile,
          roots
        });
      } catch {
        composition = undefined;
      }
    }

    const defs = new Map<string, Component>(
      (catalogue ?? []).map(c => [c.name, c])
    );
    if (composition) {
      for (const def of composition.definitions) {
        try {
          const next = defineFromEDL(def, defs.get(def.id), {
            checkDefaults: false
          });
          defs.set(def.id, next);
        } catch {
          // Ignore malformed definitions when building completion/hover schemas.
        }
      }
    } else {
      // Extract schemas from tolerant `def` blocks when composition failed.
      for (const doc of reachableDocs.values()) {
        for (const decl of doc.declarations) {
          if (decl.kind !== 'def' || !decl.name) {
            continue;
          }
          const existing = defs.get(decl.name.value);
          if (!existing) {
            const cols = [];
            for (const c of decl.columns) {
              if (
                !c.type ||
                !(COLUMN_TYPES as readonly string[]).includes(c.type.value)
              ) {
                continue;
              }
              const hasNotNull = c.flags.some(f => f.kind === 'not_null');
              const hasUnique = c.flags.some(f => f.kind === 'is_unique');
              const defVal =
                c.default?.kind === 'raw' ? c.default.parsedValue : undefined;
              try {
                cols.push(
                  column({
                    default: defVal ?? null,
                    name: c.name.value,
                    optional: !hasNotNull,
                    type: c.type.value as ColumnType,
                    unique: hasUnique
                  })
                );
              } catch {
                // Skip malformed column during broken-file recovery.
              }
            }
            try {
              defs.set(decl.name.value, component(decl.name.value, cols));
            } catch {
              // Skip malformed def during broken-file recovery.
            }
          }
        }
      }
    }

    return {
      catalogue,
      cataloguePath,
      catalogueText,
      checkResult,
      composition,
      configDir,
      configPath,
      defs,
      entryLabel: labelEntryPath(entryPath, configDir),
      entryPath,
      reachableDocs,
      roots
    };
  }

  /**
   * Resolves every entry point that reaches `filePath` (using unsaved buffers),
   * or falls back to treating `filePath` as its own standalone entry.
   */
  resolveContext(filePath: string): FileWorkspaceContext {
    const abs = resolve(filePath);
    const { configs, nearestConfig } = this.discoverConfigs(abs);
    const entries: EntryContext[] = [];
    const seenEntryKeys = new Set<string>();

    for (const cfg of configs) {
      for (const entry of cfg.entries) {
        const entryAbs = resolve(entry);
        const key = `${cfg.path}::${entryAbs}`;
        if (seenEntryKeys.has(key)) {
          continue;
        }
        if (!this.openDocs.has(entryAbs) && !isFile(entryAbs)) {
          continue;
        }
        const reachableDocs = this.collectReachableDocs(entryAbs, cfg.roots);
        if (!reachableDocs.has(abs)) {
          continue;
        }
        seenEntryKeys.add(key);
        entries.push(
          this.buildEntryContext({
            cataloguePath: cfg.catalogue,
            configDir: cfg.dir,
            configPath: cfg.path,
            entryPath: entryAbs,
            reachableDocs,
            roots: cfg.roots
          })
        );
      }
    }

    if (entries.length > 0) {
      return {
        entries,
        filePath: abs,
        nearestConfig,
        standalone: false
      };
    }

    // No configured entry reaches this file: treat it as its own entry with a hint.
    const roots = nearestConfig?.roots ?? {};
    const configDir = nearestConfig?.dir ?? dirname(abs);
    const reachableDocs = this.collectReachableDocs(abs, roots);
    entries.push(
      this.buildEntryContext({
        cataloguePath: nearestConfig?.catalogue,
        configDir,
        configPath: nearestConfig?.path,
        entryPath: abs,
        reachableDocs,
        roots
      })
    );

    return {
      entries,
      filePath: abs,
      nearestConfig,
      standalone: true
    };
  }

  /**
   * Computes merged LSP diagnostics for `filePath` across all reaching entries.
   * Identical diagnostics are merged; when only a subset of reaching entries
   * produce a diagnostic, those entry names are appended to the message.
   */
  computeDiagnostics(filePath: string): LspDiagnostic[] {
    const abs = resolve(filePath);
    const text = this.tryReadFile(abs);
    if (text === undefined) {
      return [];
    }
    const ctx = this.resolveContext(abs);
    const diagnostics: LspDiagnostic[] = [];

    if (ctx.standalone) {
      const hintMessage = ctx.nearestConfig
        ? `Not reached by any entry point in ${labelEntryPath(ctx.nearestConfig.path, dirname(abs))}; checking this file as its own entry.`
        : 'Not reached by any configured edl.json entry point; checking this file as its own entry.';
      diagnostics.push({
        code: 'standalone_entry',
        message: hintMessage,
        range: firstLineRange(text),
        severity: LSP_DIAGNOSTIC_SEVERITY.HINT,
        source: 'edl'
      });
    }

    type MergedBucket = {
      diag: CheckDiagnostic;
      entryLabels: string[];
    };
    const merged = new Map<string, MergedBucket>();

    for (const entry of ctx.entries) {
      for (const diag of entry.checkResult.diagnostics) {
        if (resolve(diag.source) !== abs) {
          continue;
        }
        const key = JSON.stringify([
          diag.line,
          diag.column,
          diag.severity,
          diag.kind,
          diag.message,
          diag.related.map(r => [resolve(r.source), r.line, r.column])
        ]);
        const existing = merged.get(key);
        if (existing) {
          if (!existing.entryLabels.includes(entry.entryLabel)) {
            existing.entryLabels.push(entry.entryLabel);
          }
        } else {
          merged.set(key, { diag, entryLabels: [entry.entryLabel] });
        }
      }
    }

    const totalEntries = ctx.entries.length;
    for (const { diag, entryLabels } of merged.values()) {
      const partialEntries =
        totalEntries > 1 && entryLabels.length < totalEntries;
      const suffix = partialEntries ? ` (in ${entryLabels.join(', ')})` : '';
      const relatedInformation: LspDiagnosticRelatedInformation[] = [];
      for (const rel of diag.related) {
        const relPath = resolve(rel.source);
        const relText = this.tryReadFile(relPath);
        relatedInformation.push({
          location: {
            range: edlLocationToLspRange(relText, rel),
            uri: filePathToUri(relPath)
          },
          message: `Related declaration (${labelEntryPath(relPath, dirname(abs))}:${rel.line}:${rel.column})`
        });
      }

      const lspDiag: LspDiagnostic = {
        code: diag.kind,
        message: `${diag.message}${suffix}`,
        range: edlLocationToLspRange(text, diag),
        severity:
          diag.severity === 'error'
            ? LSP_DIAGNOSTIC_SEVERITY.ERROR
            : LSP_DIAGNOSTIC_SEVERITY.WARNING,
        source: 'edl'
      };
      if (relatedInformation.length > 0) {
        lspDiag.relatedInformation = relatedInformation;
      }
      diagnostics.push(lspDiag);
    }

    return diagnostics;
  }

  /** Helper checking whether a file exists either open in memory or on disk. */
  fileExists(filePath: string): boolean {
    const abs = resolve(filePath);
    return this.openDocs.has(abs) || existsSync(abs);
  }
}
