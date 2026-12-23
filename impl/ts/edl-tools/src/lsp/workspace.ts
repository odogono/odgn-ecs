import {
  accessSync,
  constants,
  existsSync,
  readFileSync,
  readdirSync
} from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';

import { composeEDL, type EDLComposition } from '@odgn/ecs/edl';
import { compareCodePoints, defineFromEDL } from '@odgn/ecs/internal/edl';
import {
  COLUMN_TYPES,
  column,
  component,
  type ColumnType,
  type Component
} from '@odgn/ecs/store';

import { checkEntry, resolveIncludeTarget } from '../check';
import {
  CONFIG_FILENAME,
  findConfig,
  isDirectory,
  isFile,
  parseConfig,
  parseProjectCatalogue
} from '../config';
import { displayPath } from '../paths';
import { parseTolerant, type TolerantDocument } from '../tolerant-parser';
import type { CheckDiagnostic, CheckEntryResult, LoadedConfig } from '../types';
import {
  computeLineStarts,
  convertPosition,
  edlLocationToLspRange,
  filePathToUri,
  lspPositionToOffset,
  offsetToLspPosition,
  uriToFilePath,
  type PositionEncoding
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

export type ConfigLoadIssue = {
  message: string;
  path: string;
};

export type EntryContext = {
  catalogue?: Component[];
  catalogueError?: ConfigLoadIssue;
  cataloguePath?: string;
  catalogueText?: string;
  checkResult: CheckEntryResult;
  composition?: EDLComposition;
  configDir: string;
  configPath?: string;
  defs: Map<string, Component>;
  entryKey: string;
  entryLabel: string;
  entryPath: string;
  reachableDocs: Map<string, TolerantDocument>;
  roots: Record<string, string>;
};

export type FileWorkspaceContext = {
  configErrors: ConfigLoadIssue[];
  entries: EntryContext[];
  filePath: string;
  nearestConfig?: LoadedConfig;
  nearestConfigError?: ConfigLoadIssue;
  standalone: boolean;
};

const SKIP_DIRS = new Set(['.git', '_build', 'deps', 'dist', 'node_modules']);

/** Resolves an EDL `include` target path against `fromFile` and configured roots. */
export const resolveIncludePath = (
  include: string,
  fromFile: string,
  roots: Readonly<Record<string, string>>
): string | undefined => {
  try {
    return resolveIncludeTarget(include, fromFile, roots);
  } catch {
    return undefined;
  }
};

const applyContentChange = (
  text: string,
  change: LspContentChangeEvent,
  encoding: PositionEncoding
): string => {
  if (!change.range) {
    return change.text;
  }
  const lineStarts = computeLineStarts(text);
  const start = lspPositionToOffset(
    text,
    convertPosition(text, change.range.start, encoding, 'utf-16', lineStarts),
    lineStarts
  );
  const end = lspPositionToOffset(
    text,
    convertPosition(text, change.range.end, encoding, 'utf-16', lineStarts),
    lineStarts
  );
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

const findConfigsInDir = (rootDir: string): string[] => {
  const found: string[] = [];
  const walk = (dir: string) => {
    if (!isDirectory(dir)) {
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
        walk(full);
      }
    }
  };
  walk(resolve(rootDir));
  return found;
};

const commonAncestorDir = (paths: readonly string[]): string => {
  const dirs = paths.map(p => dirname(resolve(p)).split(sep));
  const first = dirs[0] ?? [];
  let len = first.length;
  for (let i = 1; i < dirs.length; i++) {
    const cur = dirs[i]!;
    len = Math.min(len, cur.length);
    for (let j = 0; j < len; j++) {
      if (first[j] !== cur[j]) {
        len = j;
        break;
      }
    }
  }
  if (len === 0) {
    return sep;
  }
  const joined = first.slice(0, len).join(sep);
  return joined || sep;
};

const disambiguateEntryLabels = (
  entries: EntryContext[],
  workspaceRoots: readonly string[]
): void => {
  const byLabel = new Map<string, EntryContext[]>();
  for (const entry of entries) {
    const list = byLabel.get(entry.entryLabel) ?? [];
    list.push(entry);
    byLabel.set(entry.entryLabel, list);
  }
  for (const group of byLabel.values()) {
    if (group.length < 2) {
      continue;
    }
    const baseDir =
      workspaceRoots.find(root =>
        group.every(e => !relative(root, e.entryPath).startsWith('..'))
      ) ?? commonAncestorDir(group.map(e => e.entryPath));
    for (const entry of group) {
      entry.entryLabel = displayPath(entry.entryPath, baseDir);
    }
  }
  // Expanding one label may make it collide with a different group's label.
  const labels = new Set<string>();
  const collisions = new Set<string>();
  for (const { entryLabel } of entries) {
    if (labels.has(entryLabel)) {
      collisions.add(entryLabel);
    }
    labels.add(entryLabel);
  }
  if (!collisions.size) {
    return;
  }
  const base = commonAncestorDir(
    entries.map(e => join(e.configDir, CONFIG_FILENAME))
  );
  for (const entry of entries) {
    if (entry.configPath && collisions.has(entry.entryLabel)) {
      entry.entryLabel = `${entry.entryLabel} (${displayPath(entry.configPath, base)})`;
    }
  }
};

const isConfigFilePath = (filePath: string): boolean =>
  filePath.endsWith(`/${CONFIG_FILENAME}`) ||
  filePath.endsWith(`\\${CONFIG_FILENAME}`);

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
  private cachedWorkspaceConfigs?: string[];

  setWorkspaceRoots(roots: readonly string[]): void {
    const unique = new Set<string>();
    for (const root of roots) {
      if (root) {
        unique.add(resolve(root));
      }
    }
    this.workspaceRoots = [...unique];
    this.cachedWorkspaceConfigs = undefined;
  }

  invalidateConfigCache(): void {
    this.cachedWorkspaceConfigs = undefined;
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
    if (isConfigFilePath(filePath)) {
      this.cachedWorkspaceConfigs = undefined;
    }
    return doc;
  }

  didChange(
    uri: string,
    version: number,
    changes: readonly LspContentChangeEvent[],
    encoding: PositionEncoding = 'utf-16'
  ): OpenDocument | undefined {
    const filePath = uriToFilePath(uri);
    if (!filePath) {
      return undefined;
    }
    const existing = this.openDocs.get(filePath);
    let text = existing?.text ?? '';
    for (const change of changes) {
      text = applyContentChange(text, change, encoding);
    }
    const doc: OpenDocument = { path: filePath, text, uri, version };
    this.openDocs.set(filePath, doc);
    if (isConfigFilePath(filePath)) {
      this.cachedWorkspaceConfigs = undefined;
    }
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
      if (isConfigFilePath(filePath)) {
        this.cachedWorkspaceConfigs = undefined;
      }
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
    if (isConfigFilePath(filePath)) {
      this.cachedWorkspaceConfigs = undefined;
    }
    return filePath;
  }

  getOpenDocuments(): OpenDocument[] {
    return [...this.openDocs.values()];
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

  private tryLoadConfig(configPath: string): {
    config?: LoadedConfig;
    error?: ConfigLoadIssue;
  } {
    const abs = resolve(configPath);
    let text: string;
    try {
      text = this.readFile(abs);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      return {
        error: { message: `Cannot read config ${abs}: ${reason}`, path: abs }
      };
    }
    try {
      const config = parseConfig(text, abs);
      const missing = config.entries.filter(path => !this.entryReadable(path));
      // Valid siblings still provide context even when another entry is unavailable.
      if (missing.length) {
        return {
          config,
          error: {
            message: `Cannot read EDL entries: ${missing.map(path => displayPath(path, config.dir)).join(', ')}`,
            path: abs
          }
        };
      }
      return { config };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return { error: { message, path: abs } };
    }
  }

  private getWorkspaceConfigPaths(): string[] {
    if (this.cachedWorkspaceConfigs !== undefined) {
      return this.cachedWorkspaceConfigs;
    }
    const found = new Set<string>();
    for (const root of this.workspaceRoots) {
      for (const cfgPath of findConfigsInDir(root)) {
        found.add(cfgPath);
      }
    }
    this.cachedWorkspaceConfigs = [...found].sort(compareCodePoints);
    return this.cachedWorkspaceConfigs;
  }

  private nearestConfigPath(filePath: string): string | undefined {
    return findConfig(
      dirname(filePath),
      path => this.openDocs.has(path) || isFile(path)
    );
  }

  private entryReadable(path: string): boolean {
    if (this.openDocs.has(path)) {
      return true;
    }
    if (!isFile(path)) {
      return false;
    }
    try {
      accessSync(path, constants.R_OK);
      return true;
    } catch {
      return false;
    }
  }

  /** Validate project inputs at their own URIs, even when only the EDL is open. */
  projectInputs() {
    const paths = new Set(this.getWorkspaceConfigPaths());
    for (const doc of this.openDocs.values()) {
      const path = this.nearestConfigPath(doc.path);
      if (path) {
        paths.add(path);
      }
    }
    const diagnostics = new Map<string, LspDiagnostic[]>();
    const catalogues = new Set<string>();
    const record = (path: string, code: string, error?: ConfigLoadIssue) => {
      diagnostics.set(
        path,
        error
          ? [
              {
                code,
                message: error.message,
                range: firstLineRange(this.tryReadFile(path) ?? ''),
                severity: LSP_DIAGNOSTIC_SEVERITY.ERROR,
                source: 'edl'
              }
            ]
          : []
      );
    };
    for (const path of paths) {
      const { config, error } = this.tryLoadConfig(path);
      record(path, 'invalid_config', error);
      if (config?.catalogue) {
        catalogues.add(config.catalogue);
      }
    }
    for (const path of catalogues) {
      record(path, 'invalid_catalogue', this.loadCatalogue(path).error);
    }
    return { catalogues, diagnostics };
  }

  private discoverConfigs(filePath: string): {
    configErrors: ConfigLoadIssue[];
    configs: LoadedConfig[];
    nearestConfig?: LoadedConfig;
    nearestConfigError?: ConfigLoadIssue;
  } {
    const configPaths = new Set<string>(this.getWorkspaceConfigPaths());
    const nearestAbs = this.nearestConfigPath(filePath);
    if (nearestAbs) {
      configPaths.add(nearestAbs);
    }
    // Also check any open edl.json buffers directly.
    for (const open of this.openDocs.values()) {
      if (isConfigFilePath(open.path)) {
        configPaths.add(open.path);
      }
    }

    const configs: LoadedConfig[] = [];
    const configErrors: ConfigLoadIssue[] = [];
    let nearestConfig: LoadedConfig | undefined;
    let nearestConfigError: ConfigLoadIssue | undefined;

    for (const cfgPath of [...configPaths].sort(compareCodePoints)) {
      const loaded = this.tryLoadConfig(cfgPath);
      if (loaded.config) {
        configs.push(loaded.config);
        if (cfgPath === nearestAbs) {
          nearestConfig = loaded.config;
        }
      }
      if (loaded.error) {
        configErrors.push(loaded.error);
        if (cfgPath === nearestAbs) {
          nearestConfigError = loaded.error;
        }
      }
    }
    return { configErrors, configs, nearestConfig, nearestConfigError };
  }

  private loadCatalogue(cataloguePath: string | undefined): {
    components?: Component[];
    error?: ConfigLoadIssue;
    text?: string;
  } {
    if (!cataloguePath) {
      return {};
    }
    const abs = resolve(cataloguePath);
    let text: string;
    try {
      text = this.readFile(abs);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      return {
        error: { message: `Cannot read catalogue ${abs}: ${reason}`, path: abs }
      };
    }
    try {
      return { components: parseProjectCatalogue(text), text };
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      return {
        error: { message: `Invalid catalogue ${abs}: ${reason}`, path: abs }
      };
    }
  }

  private buildEntryContext(options: {
    cataloguePath?: string;
    configDir: string;
    configPath?: string;
    entryKey: string;
    entryPath: string;
    reachableDocs: Map<string, TolerantDocument>;
    roots: Record<string, string>;
  }): EntryContext {
    const {
      cataloguePath,
      configDir,
      configPath,
      entryKey,
      entryPath,
      reachableDocs,
      roots
    } = options;
    const {
      components: catalogue,
      error: catalogueError,
      text: catalogueText
    } = this.loadCatalogue(cataloguePath);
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
      catalogueError,
      cataloguePath,
      catalogueText,
      checkResult,
      composition,
      configDir,
      configPath,
      defs,
      entryKey,
      entryLabel: displayPath(entryPath, configDir),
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
    const { configErrors, configs, nearestConfig, nearestConfigError } =
      this.discoverConfigs(abs);
    const entries: EntryContext[] = [];
    const seenEntryKeys = new Set<string>();

    for (const cfg of configs) {
      for (const entry of cfg.entries) {
        const entryAbs = resolve(entry);
        const key = `${cfg.path}::${entryAbs}`;
        if (seenEntryKeys.has(key)) {
          continue;
        }
        if (!this.entryReadable(entryAbs)) {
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
            entryKey: key,
            entryPath: entryAbs,
            reachableDocs,
            roots: cfg.roots
          })
        );
      }
    }

    if (entries.length > 0) {
      disambiguateEntryLabels(entries, this.workspaceRoots);
      return {
        configErrors,
        entries,
        filePath: abs,
        nearestConfig,
        nearestConfigError,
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
        entryKey: `${nearestConfig?.path ?? ''}::${abs}`,
        entryPath: abs,
        reachableDocs,
        roots
      })
    );

    return {
      configErrors,
      entries,
      filePath: abs,
      nearestConfig,
      nearestConfigError,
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
    const headerRange = firstLineRange(text);

    // A project outside this file's ancestors may reach it through an include.
    const unknownReachability = ctx.standalone && ctx.configErrors.length > 0;
    if (ctx.standalone && !unknownReachability) {
      const hintMessage = ctx.nearestConfig
        ? `Not reached by any entry point in ${displayPath(ctx.nearestConfig.path, dirname(abs))}; checking this file as its own entry.`
        : 'Not reached by any configured edl.json entry point; checking this file as its own entry.';
      diagnostics.push({
        code: 'standalone_entry',
        message: hintMessage,
        range: headerRange,
        severity: LSP_DIAGNOSTIC_SEVERITY.HINT,
        source: 'edl'
      });
    }

    type MergedBucket = {
      diag: CheckDiagnostic;
      entryKeys: Set<string>;
      entryLabels: string[];
    };
    const merged = new Map<string, MergedBucket>();

    for (const entry of ctx.entries) {
      const blocked = entry.catalogueError || unknownReachability;
      for (const diag of entry.checkResult.diagnostics) {
        if (blocked && diag.kind !== 'syntax') {
          continue;
        }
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
          if (!existing.entryKeys.has(entry.entryKey)) {
            existing.entryKeys.add(entry.entryKey);
            existing.entryLabels.push(entry.entryLabel);
          }
        } else {
          merged.set(key, {
            diag,
            entryKeys: new Set([entry.entryKey]),
            entryLabels: [entry.entryLabel]
          });
        }
      }
    }

    const totalEntries = ctx.entries.length;
    for (const { diag, entryKeys, entryLabels } of merged.values()) {
      const partialEntries = totalEntries > 1 && entryKeys.size < totalEntries;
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
          message: `Related declaration (${displayPath(relPath, dirname(abs))}:${rel.line}:${rel.column})`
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
