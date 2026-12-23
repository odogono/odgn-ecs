import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { afterEach, describe, expect, test } from 'bun:test';

import {
  LSP_DIAGNOSTIC_SEVERITY,
  createLspTransport,
  filePathToUri,
  uriToFilePath,
  type JsonRpcMessage,
  type JsonRpcNotification,
  type JsonRpcResponse,
  type LspCompletionItem,
  type LspDiagnostic,
  type LspDocumentSymbol,
  type LspHover,
  type LspLocation,
  type LspTextEdit
} from '../lsp/index';
import { LSP_UTF8 } from '../lsp/positions';

const positionEntry = (column: string) =>
  `def position {\n  shared: int\n  ${column}: int\n}\ninclude "shared.edl"\n`;

const HERE = import.meta.dirname;
const CLI_PATH = resolve(HERE, '..', 'cli.ts');
const REPO_ROOT = resolve(HERE, '..', '..', '..', '..', '..');
const EXAMPLE_DIR = resolve(REPO_ROOT, 'examples', 'edl');

const temps: string[] = [];
const activeClients: LspTestClient[] = [];

const makeTemp = () => {
  const dir = mkdtempSync(join(tmpdir(), 'edl-lsp-test-'));
  temps.push(dir);
  return dir;
};

type PublishedDiagnostics = {
  diagnostics: LspDiagnostic[];
  uri: string;
};

class LspTestClient {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly transport;
  private nextId = 1;
  private readonly pending = new Map<
    number,
    { reject: (err: Error) => void; resolve: (result: unknown) => void }
  >();
  private readonly diagLog: PublishedDiagnostics[] = [];
  private readonly diagWaiters: {
    predicate: (entry: PublishedDiagnostics) => boolean;
    resolve: (entry: PublishedDiagnostics) => void;
  }[] = [];
  readonly stderrChunks: string[] = [];
  readonly exitCodePromise: Promise<number | null>;

  constructor() {
    this.child = spawn(process.execPath, [CLI_PATH, 'lsp', '--stdio'], {
      stdio: ['pipe', 'pipe', 'pipe']
    });
    this.child.stderr.on('data', chunk => {
      this.stderrChunks.push(String(chunk));
    });
    this.exitCodePromise = new Promise(res => {
      this.child.once('exit', code => res(code));
    });
    this.transport = createLspTransport(
      this.child.stdout,
      this.child.stdin,
      msg => this.onMessage(msg)
    );
    activeClients.push(this);
  }

  private onMessage(msg: JsonRpcMessage) {
    if ('id' in msg && !('method' in msg)) {
      const resp = msg as JsonRpcResponse;
      const waiter =
        typeof resp.id === 'number' ? this.pending.get(resp.id) : undefined;
      if (waiter) {
        this.pending.delete(resp.id as number);
        if (resp.error) {
          waiter.reject(
            new Error(`LSP error ${resp.error.code}: ${resp.error.message}`)
          );
        } else {
          waiter.resolve(resp.result);
        }
      }
      return;
    }
    if ('method' in msg && !('id' in msg)) {
      const notif = msg as JsonRpcNotification;
      if (notif.method === 'textDocument/publishDiagnostics') {
        const entry = notif.params as PublishedDiagnostics;
        this.diagLog.push(entry);
        for (let i = this.diagWaiters.length - 1; i >= 0; i--) {
          const waiter = this.diagWaiters[i]!;
          if (waiter.predicate(entry)) {
            this.diagWaiters.splice(i, 1);
            waiter.resolve(entry);
          }
        }
      }
    }
  }

  request<T>(method: string, params?: unknown): Promise<T> {
    const id = this.nextId++;
    return new Promise<T>((res, rej) => {
      this.pending.set(id, {
        reject: rej,
        resolve: val => res(val as T)
      });
      this.transport.send({ id, jsonrpc: '2.0', method, params });
    });
  }

  notify(method: string, params?: unknown): void {
    this.transport.send({ jsonrpc: '2.0', method, params });
  }

  waitForDiagnostics(
    uri: string,
    predicate: (diags: LspDiagnostic[]) => boolean = () => true,
    afterIndex = this.diagLog.length
  ): Promise<PublishedDiagnostics> {
    for (let i = afterIndex; i < this.diagLog.length; i++) {
      const entry = this.diagLog[i]!;
      if (entry.uri === uri && predicate(entry.diagnostics)) {
        return Promise.resolve(entry);
      }
    }
    return new Promise((res, rej) => {
      const timer = setTimeout(() => {
        rej(
          new Error(
            `Timed out waiting for publishDiagnostics on ${uri}. Received: ${JSON.stringify(
              this.diagLog.slice(afterIndex)
            )}`
          )
        );
      }, 5000);
      this.diagWaiters.push({
        predicate: entry => entry.uri === uri && predicate(entry.diagnostics),
        resolve: entry => {
          clearTimeout(timer);
          res(entry);
        }
      });
    });
  }

  diagnosticsSince(cursor: number) {
    return this.diagLog.slice(cursor);
  }

  diagCursor(): number {
    return this.diagLog.length;
  }

  async initialize(rootDir: string, positionEncodings?: string[]) {
    const initResult = await this.request<{
      capabilities: Record<string, unknown>;
      serverInfo?: { name: string };
    }>('initialize', {
      capabilities: { general: { positionEncodings } },
      rootUri: filePathToUri(rootDir),
      workspaceFolders: [{ name: 'test', uri: filePathToUri(rootDir) }]
    });
    this.notify('initialized', {});
    return initResult;
  }

  async shutdownAndExit(): Promise<number | null> {
    await this.request('shutdown', null);
    this.notify('exit');
    return this.exitCodePromise;
  }

  kill() {
    this.transport.close();
    if (!this.child.killed) {
      this.child.kill();
    }
  }
}

afterEach(() => {
  while (activeClients.length > 0) {
    activeClients.pop()!.kill();
  }
  while (temps.length > 0) {
    rmSync(temps.pop()!, { force: true, recursive: true });
  }
});

describe('edl lsp over stdio', () => {
  test('initializes with expected capabilities (no rename or code actions) and exits cleanly', async () => {
    const client = new LspTestClient();
    const init = await client.initialize(EXAMPLE_DIR);

    expect(init.serverInfo?.name).toBe('edl-lsp');
    expect(init.capabilities.definitionProvider).toBe(true);
    expect(init.capabilities.hoverProvider).toBe(true);
    expect(init.capabilities.completionProvider).toBeDefined();
    expect(init.capabilities.referencesProvider).toBe(true);
    expect(init.capabilities.documentSymbolProvider).toBe(true);
    expect(init.capabilities.documentFormattingProvider).toBe(true);
    expect(init.capabilities.renameProvider).toBeUndefined();
    expect(init.capabilities.codeActionProvider).toBeUndefined();

    const code = await client.shutdownAndExit();
    expect(code).toBe(0);
    expect(client.stderrChunks.join('')).toBe('');
  });

  test('walks Provenance in examples/edl from Override to Entity to Atom to components.json and shows full Hover', async () => {
    const client = new LspTestClient();
    await client.initialize(EXAMPLE_DIR);

    const worldPath = resolve(EXAMPLE_DIR, 'world.edl');
    const generatedPath = resolve(EXAMPLE_DIR, 'generated.edl');
    const atomsPath = resolve(EXAMPLE_DIR, 'shared', 'atoms.edl');
    const cataloguePath = resolve(EXAMPLE_DIR, 'components.json');

    const worldUri = filePathToUri(worldPath);
    const cursor = client.diagCursor();
    client.notify('textDocument/didOpen', {
      textDocument: {
        languageId: 'edl',
        text: readFileSync(worldPath, 'utf8'),
        uri: worldUri,
        version: 1
      }
    });
    const diagMsg = await client.waitForDiagnostics(
      worldUri,
      () => true,
      cursor
    );
    expect(diagMsg.diagnostics).toEqual([]);

    // Step 1: Go to definition on `x` in `override north_gate { position { x: 6 } }` (world.edl line 6, col 14 -> 0-based line 5, char 13)
    const hop1 = await client.request<LspLocation[]>(
      'textDocument/definition',
      {
        position: { character: 13, line: 5 },
        textDocument: { uri: worldUri }
      }
    );
    expect(hop1).toHaveLength(1);
    expect(uriToFilePath(hop1[0]!.uri)).toBe(generatedPath);
    expect(hop1[0]!.range.start).toEqual({ character: 13, line: 16 });

    // Hover at the Override shows schema and all three Provenance contributions
    const hover = await client.request<LspHover | null>('textDocument/hover', {
      position: { character: 13, line: 5 },
      textDocument: { uri: worldUri }
    });
    expect(hover).not.toBeNull();
    expect(hover!.contents.value).toContain('position.x');
    expect(hover!.contents.value).toContain('int not null');
    expect(hover!.contents.value).toContain('Effective value: `6`');
    expect(hover!.contents.value).toContain('atom gate');
    expect(hover!.contents.value).toContain('entity north_gate');
    expect(hover!.contents.value).toContain('override north_gate');

    // Step 2: Go to definition from `generated.edl` (`entity north_gate` -> `position { x: 5 y: 0 }`) jumps to `shared/atoms.edl`
    const hop2 = await client.request<LspLocation[]>(
      'textDocument/definition',
      {
        position: hop1[0]!.range.start,
        textDocument: { uri: hop1[0]!.uri }
      }
    );
    expect(hop2).toHaveLength(1);
    expect(uriToFilePath(hop2[0]!.uri)).toBe(atomsPath);
    expect(hop2[0]!.range.start).toEqual({ character: 13, line: 7 });

    // Step 3: Go to definition from `shared/atoms.edl` (`atom gate` -> `position { x: 0 y: 0 }`) jumps to `components.json`
    const hop3 = await client.request<LspLocation[]>(
      'textDocument/definition',
      {
        position: hop2[0]!.range.start,
        textDocument: { uri: hop2[0]!.uri }
      }
    );
    expect(hop3).toHaveLength(1);
    expect(uriToFilePath(hop3[0]!.uri)).toBe(cataloguePath);
    const catalogueLines = readFileSync(cataloguePath, 'utf8').split('\n');
    const targetLine = catalogueLines[hop3[0]!.range.start.line]!;
    expect(targetLine).toContain('"name": "x"');

    // Other definition targets: include, override target, base atom, $reference segments
    const incJump = await client.request<LspLocation[]>(
      'textDocument/definition',
      {
        position: { character: 12, line: 2 },
        textDocument: { uri: worldUri }
      }
    );
    expect(uriToFilePath(incJump[0]!.uri)).toBe(generatedPath);

    const ovTargetJump = await client.request<LspLocation[]>(
      'textDocument/definition',
      {
        position: { character: 11, line: 4 },
        textDocument: { uri: worldUri }
      }
    );
    expect(uriToFilePath(ovTargetJump[0]!.uri)).toBe(generatedPath);
    expect(ovTargetJump[0]!.range.start.line).toBe(14);

    // Reference `$north_gate.position.x` in `world.edl` line 12 (0-based line 11):
    // `  position { x: $north_gate.position.x y: 0 }`
    const refEntityJump = await client.request<LspLocation[]>(
      'textDocument/definition',
      {
        position: { character: 20, line: 11 }, // inside `north_gate`
        textDocument: { uri: worldUri }
      }
    );
    expect(uriToFilePath(refEntityJump[0]!.uri)).toBe(generatedPath);
    expect(refEntityJump[0]!.range.start.line).toBe(14);

    const refPropJump = await client.request<LspLocation[]>(
      'textDocument/definition',
      {
        position: { character: 37, line: 11 }, // on `x`
        textDocument: { uri: worldUri }
      }
    );
    expect(uriToFilePath(refPropJump[0]!.uri)).toBe(worldPath);
    expect(refPropJump[0]!.range.start).toEqual({ character: 13, line: 5 });

    // Base atom jump in `generated.edl`: `entity north_gate : gate {` (line 15, 0-based line 14, char 21)
    const baseJump = await client.request<LspLocation[]>(
      'textDocument/definition',
      {
        position: { character: 21, line: 14 },
        textDocument: { uri: filePathToUri(generatedPath) }
      }
    );
    expect(uriToFilePath(baseJump[0]!.uri)).toBe(atomsPath);
    expect(baseJump[0]!.range.start.line).toBe(6);

    // Find references for `north_gate` across the project (entity + override + 2 $refs)
    const refs = await client.request<LspLocation[]>(
      'textDocument/references',
      {
        context: { includeDeclaration: true },
        position: { character: 11, line: 4 },
        textDocument: { uri: worldUri }
      }
    );
    expect(refs.length).toBe(4);

    expect(await client.shutdownAndExit()).toBe(0);
  });

  test('uses unsaved buffers and updates open files when an included file is edited', async () => {
    const dir = makeTemp();
    cpSync(EXAMPLE_DIR, dir, { recursive: true });

    const client = new LspTestClient();
    await client.initialize(dir);

    const worldPath = resolve(dir, 'world.edl');
    const atomsPath = resolve(dir, 'shared', 'atoms.edl');
    const worldUri = filePathToUri(worldPath);
    const atomsUri = filePathToUri(atomsPath);
    const originalWorld = readFileSync(worldPath, 'utf8');
    const originalAtoms = readFileSync(atomsPath, 'utf8');

    // Open both world.edl and included shared/atoms.edl
    let cursor = client.diagCursor();
    client.notify('textDocument/didOpen', {
      textDocument: {
        languageId: 'edl',
        text: originalWorld,
        uri: worldUri,
        version: 1
      }
    });
    const initWorldDiags = await client.waitForDiagnostics(
      worldUri,
      () => true,
      cursor
    );
    expect(initWorldDiags.diagnostics).toEqual([]);

    cursor = client.diagCursor();
    client.notify('textDocument/didOpen', {
      textDocument: {
        languageId: 'edl',
        text: originalAtoms,
        uri: atomsUri,
        version: 1
      }
    });
    await client.waitForDiagnostics(atomsUri, () => true, cursor);

    // 1. Unsaved edit to world.edl introduces a schema error without touching disk
    cursor = client.diagCursor();
    client.notify('textDocument/didChange', {
      contentChanges: [
        {
          text: originalWorld.replace(
            'position { x: 6 }',
            'position { x: "oops" }'
          )
        }
      ],
      textDocument: { uri: worldUri, version: 2 }
    });
    const badWorld = await client.waitForDiagnostics(
      worldUri,
      ds => ds.some(d => d.code === 'invalid_value'),
      cursor
    );
    expect(badWorld.diagnostics[0]!.severity).toBe(
      LSP_DIAGNOSTIC_SEVERITY.ERROR
    );
    // File on disk is untouched
    expect(readFileSync(worldPath, 'utf8')).toBe(originalWorld);

    // Revert unsaved edit to world.edl
    cursor = client.diagCursor();
    client.notify('textDocument/didChange', {
      contentChanges: [{ text: originalWorld }],
      textDocument: { uri: worldUri, version: 3 }
    });
    const cleanWorld = await client.waitForDiagnostics(
      worldUri,
      ds => ds.length === 0,
      cursor
    );
    expect(cleanWorld.diagnostics).toEqual([]);

    // 2. Unsaved edit to included file `shared/atoms.edl` changes `atom gate`'s `x: 0` to `x: 42`
    cursor = client.diagCursor();
    client.notify('textDocument/didChange', {
      contentChanges: [{ text: originalAtoms.replace('x: 0', 'x: 42') }],
      textDocument: { uri: atomsUri, version: 2 }
    });
    await client.waitForDiagnostics(worldUri, () => true, cursor);

    // Hover on world.edl now shows the unsaved value `42` from `shared/atoms.edl`!
    const updatedHover = await client.request<LspHover | null>(
      'textDocument/hover',
      {
        position: { character: 13, line: 5 },
        textDocument: { uri: worldUri }
      }
    );
    expect(updatedHover!.contents.value).toContain('`atom gate` = `42`');

    // 3. Unsaved edit to `shared/atoms.edl` removes `atom gate` -> `generated.edl` / `world.edl` break
    // Open generated.edl too so we verify diagnostic propagation into an open file that includes atoms.edl
    const generatedPath = resolve(dir, 'generated.edl');
    const generatedUri = filePathToUri(generatedPath);
    client.notify('textDocument/didOpen', {
      textDocument: {
        languageId: 'edl',
        text: readFileSync(generatedPath, 'utf8'),
        uri: generatedUri,
        version: 1
      }
    });
    cursor = client.diagCursor();
    client.notify('textDocument/didChange', {
      contentChanges: [
        { text: originalAtoms.replace('atom gate {', 'atom other_gate {') }
      ],
      textDocument: { uri: atomsUri, version: 3 }
    });
    const brokenGen = await client.waitForDiagnostics(
      generatedUri,
      ds => ds.some(d => d.code === 'unknown_atom'),
      cursor
    );
    expect(brokenGen.diagnostics.some(d => d.code === 'unknown_atom')).toBe(
      true
    );

    expect(await client.shutdownAndExit()).toBe(0);
  });

  test('merges multi-entry diagnostics, names affected entries, lists differing Hover values, and hints unreachable files', async () => {
    const dir = makeTemp();
    writeFileSync(
      join(dir, 'edl.json'),
      JSON.stringify({ entries: ['entry_a.edl', 'entry_b.edl'] })
    );
    writeFileSync(
      join(dir, 'shared.edl'),
      [
        'def stats {',
        '  hp: int not null',
        '  code: string is_unique',
        '}',
        '',
        'entity hero {',
        '  stats { hp: 10 code: "hero" }',
        '}',
        ''
      ].join('\n')
    );
    writeFileSync(
      join(dir, 'entry_a.edl'),
      [
        'include "shared.edl"',
        'override hero { stats { hp: 20 } }',
        'entity rival { stats { hp: 5 code: "hero" } }',
        ''
      ].join('\n')
    );
    writeFileSync(
      join(dir, 'entry_b.edl'),
      ['include "shared.edl"', 'override hero { stats { hp: 30 } }', ''].join(
        '\n'
      )
    );
    writeFileSync(
      join(dir, 'orphan.edl'),
      'def p { x: int not null }\nentity solo { p { x: "wrong" } }\n'
    );

    const client = new LspTestClient();
    await client.initialize(dir);

    // 1. Open shared.edl: hover on `hp: 10` shows differing values across entry_a and entry_b
    const sharedPath = resolve(dir, 'shared.edl');
    const sharedUri = filePathToUri(sharedPath);
    const sharedText = readFileSync(sharedPath, 'utf8');
    let cursor = client.diagCursor();
    client.notify('textDocument/didOpen', {
      textDocument: {
        languageId: 'edl',
        text: sharedText,
        uri: sharedUri,
        version: 1
      }
    });
    const sharedDiags = await client.waitForDiagnostics(
      sharedUri,
      () => true,
      cursor
    );
    expect(sharedDiags.diagnostics).toEqual([]);

    const hover = await client.request<LspHover | null>('textDocument/hover', {
      position: { character: 11, line: 6 }, // `hp` in `stats { hp: 10 code: "hero" }`
      textDocument: { uri: sharedUri }
    });
    expect(hover).not.toBeNull();
    expect(hover!.contents.value).toContain('differs across entry points');
    expect(hover!.contents.value).toContain('entry_a.edl');
    expect(hover!.contents.value).toContain('`20`');
    expect(hover!.contents.value).toContain('entry_b.edl');
    expect(hover!.contents.value).toContain('`30`');

    // 2. Introduce an error in shared.edl that affects BOTH entries -> merged into one without entry suffix
    // Also make entry_a report a unique_conflict on shared.edl by putting rival before hero? Wait: unique conflict reports on second entity (`rival` in entry_a).
    // Let's make shared.edl have an invalid value (affects both) AND check entry-specific diagnostic when entry_a defines an extra conflict on shared.edl!
    writeFileSync(
      join(dir, 'entry_a.edl'),
      [
        'def extra { flag: boolean not null }',
        'include "shared.edl"',
        'override hero { stats { hp: 20 } }',
        ''
      ].join('\n')
    );
    // In shared.edl: `code: 123` fails in BOTH entries (merged), while `extra { flag: "nope" }` fails only in entry_a (in entry_b it's unchecked_component warning)
    cursor = client.diagCursor();
    client.notify('textDocument/didChange', {
      contentChanges: [
        {
          text: [
            'def stats {',
            '  hp: int not null',
            '  code: string is_unique',
            '}',
            '',
            'entity hero {',
            '  stats { hp: 10 code: 123 }',
            '  extra { flag: "nope" }',
            '}',
            ''
          ].join('\n')
        }
      ],
      textDocument: { uri: sharedUri, version: 2 }
    });
    const mergedDiags = await client.waitForDiagnostics(
      sharedUri,
      ds => ds.some(d => d.code === 'invalid_value'),
      cursor
    );
    const codeErrors = mergedDiags.diagnostics.filter(
      d => d.code === 'invalid_value' && d.range.start.line === 6
    );
    expect(codeErrors).toHaveLength(1);
    expect(codeErrors[0]!.message).not.toContain('entry_a.edl');
    expect(codeErrors[0]!.message).not.toContain('entry_b.edl');

    const extraError = mergedDiags.diagnostics.find(
      d => d.code === 'invalid_value' && d.range.start.line === 7
    );
    expect(extraError).toBeDefined();
    expect(extraError!.message).toContain('(in entry_a.edl)');

    // 3. Open orphan.edl (not reached by any entry in edl.json) -> Hint diagnostic + its own error
    const orphanPath = resolve(dir, 'orphan.edl');
    const orphanUri = filePathToUri(orphanPath);
    cursor = client.diagCursor();
    client.notify('textDocument/didOpen', {
      textDocument: {
        languageId: 'edl',
        text: readFileSync(orphanPath, 'utf8'),
        uri: orphanUri,
        version: 1
      }
    });
    const orphanDiags = await client.waitForDiagnostics(
      orphanUri,
      () => true,
      cursor
    );
    expect(
      orphanDiags.diagnostics.some(
        d =>
          d.severity === LSP_DIAGNOSTIC_SEVERITY.HINT &&
          d.code === 'standalone_entry'
      )
    ).toBe(true);
    expect(
      orphanDiags.diagnostics.some(
        d =>
          d.severity === LSP_DIAGNOSTIC_SEVERITY.ERROR &&
          d.code === 'invalid_value'
      )
    ).toBe(true);

    expect(await client.shutdownAndExit()).toBe(0);
  });

  test('keeps completion, documentSymbol, and navigation working on broken files, and formats valid files only', async () => {
    const dir = makeTemp();
    cpSync(EXAMPLE_DIR, dir, { recursive: true });

    const client = new LspTestClient();
    await client.initialize(dir);

    const worldPath = resolve(dir, 'world.edl');
    const atomsPath = resolve(dir, 'shared', 'atoms.edl');
    const worldUri = filePathToUri(worldPath);

    // Open a broken version of world.edl (unclosed brace + incomplete line)
    const brokenText = [
      'include "generated.edl"',
      '',
      'entity broken_hero : gate {',
      '  position { x: 10 }',
      '  door { ',
      '  # unclosed!'
    ].join('\n');

    let cursor = client.diagCursor();
    client.notify('textDocument/didOpen', {
      textDocument: {
        languageId: 'edl',
        text: brokenText,
        uri: worldUri,
        version: 1
      }
    });
    const diags = await client.waitForDiagnostics(worldUri, () => true, cursor);
    expect(diags.diagnostics.some(d => d.code === 'syntax')).toBe(true);

    // 1. Document outline still works on the broken file
    const symbols = await client.request<LspDocumentSymbol[]>(
      'textDocument/documentSymbol',
      { textDocument: { uri: worldUri } }
    );
    expect(symbols.map(s => s.name)).toContain('broken_hero');
    const heroSym = symbols.find(s => s.name === 'broken_hero')!;
    expect(heroSym.children?.map(c => c.name)).toContain('position');

    // 2. Completion inside `door { ` suggests catalogue columns `locked` and `target`
    const propCompletions = await client.request<LspCompletionItem[]>(
      'textDocument/completion',
      {
        position: { character: 9, line: 4 },
        textDocument: { uri: worldUri }
      }
    );
    expect(propCompletions.map(c => c.label)).toEqual(
      expect.arrayContaining(['locked', 'target'])
    );

    // 3. Go to definition on `: gate` and `position { x: 10 }` still navigate into `shared/atoms.edl`!
    const baseJump = await client.request<LspLocation[]>(
      'textDocument/definition',
      {
        position: { character: 22, line: 2 },
        textDocument: { uri: worldUri }
      }
    );
    expect(uriToFilePath(baseJump[0]!.uri)).toBe(atomsPath);

    const propJump = await client.request<LspLocation[]>(
      'textDocument/definition',
      {
        position: { character: 13, line: 3 },
        textDocument: { uri: worldUri }
      }
    );
    expect(uriToFilePath(propJump[0]!.uri)).toBe(atomsPath);
    expect(propJump[0]!.range.start).toEqual({ character: 13, line: 7 });

    // 4. Formatting on broken file returns no edits (leaves file untouched)
    const brokenFmt = await client.request<LspTextEdit[]>(
      'textDocument/formatting',
      { textDocument: { uri: worldUri } }
    );
    expect(brokenFmt).toEqual([]);

    // 5. Formatting on a valid but unformatted file returns a single canonical edit
    cursor = client.diagCursor();
    client.notify('textDocument/didChange', {
      contentChanges: [
        {
          text: 'include "generated.edl"\n\n\noverride   north_gate {\n    position {  x:   6 }\n}\n'
        }
      ],
      textDocument: { uri: worldUri, version: 2 }
    });
    await client.waitForDiagnostics(worldUri, () => true, cursor);

    const validFmt = await client.request<LspTextEdit[]>(
      'textDocument/formatting',
      { textDocument: { uri: worldUri } }
    );
    expect(validFmt).toHaveLength(1);
    expect(validFmt[0]!.newText).toBe(
      'include "generated.edl"\n\noverride north_gate {\n  position { x: 6 }\n}\n'
    );

    // 6. Reference completion after `$north_gate.` and `$north_gate.position.`
    const compRefText = [
      'include "generated.edl"',
      'entity probe {',
      '  position { x: $north_gate. }',
      '}'
    ].join('\n');
    client.notify('textDocument/didChange', {
      contentChanges: [{ text: compRefText }],
      textDocument: { uri: worldUri, version: 3 }
    });
    const refCompItems = await client.request<LspCompletionItem[]>(
      'textDocument/completion',
      {
        position: { character: 28, line: 2 },
        textDocument: { uri: worldUri }
      }
    );
    expect(refCompItems.map(c => c.label)).toEqual(
      expect.arrayContaining(['door', 'label', 'position'])
    );

    expect(await client.shutdownAndExit()).toBe(0);
  });

  test('completes def column types and flags on broken def blocks', async () => {
    const dir = makeTemp();
    mkdirSync(dir, { recursive: true });
    const filePath = resolve(dir, 'defs.edl');
    const uri = filePathToUri(filePath);
    const client = new LspTestClient();
    await client.initialize(dir);

    client.notify('textDocument/didOpen', {
      textDocument: {
        languageId: 'edl',
        text: 'def health {\n  max: \n  min: int \n',
        uri,
        version: 1
      }
    });

    const typeItems = await client.request<LspCompletionItem[]>(
      'textDocument/completion',
      {
        position: { character: 7, line: 1 },
        textDocument: { uri }
      }
    );
    expect(typeItems.map(i => i.label)).toEqual(
      expect.arrayContaining(['int', 'string', 'boolean', 'eid'])
    );

    const flagItems = await client.request<LspCompletionItem[]>(
      'textDocument/completion',
      {
        position: { character: 11, line: 2 },
        textDocument: { uri }
      }
    );
    expect(flagItems.map(i => i.label)).toEqual(
      expect.arrayContaining(['not null', 'null', 'is_unique', 'default'])
    );

    expect(await client.shutdownAndExit()).toBe(0);
  });

  test('supports incremental didChange and jumps from lowest property to EDL def column', async () => {
    const dir = makeTemp();
    mkdirSync(dir, { recursive: true });
    const filePath = resolve(dir, 'world.edl');
    const uri = filePathToUri(filePath);
    const initial = [
      'def stats {',
      '  hp: int not null',
      '}',
      '',
      'entity hero {',
      '  stats { hp: 10 }',
      '}',
      ''
    ].join('\n');
    writeFileSync(filePath, initial);

    const client = new LspTestClient();
    await client.initialize(dir);

    let cursor = client.diagCursor();
    client.notify('textDocument/didOpen', {
      textDocument: {
        languageId: 'edl',
        text: initial,
        uri,
        version: 1
      }
    });
    await client.waitForDiagnostics(uri, () => true, cursor);

    // Jump from lowest contribution `hp: 10` (line 5, char 10) -> `def stats` column `hp` (line 1, char 2)
    const defJump = await client.request<LspLocation[]>(
      'textDocument/definition',
      {
        position: { character: 10, line: 5 },
        textDocument: { uri }
      }
    );
    expect(defJump).toHaveLength(1);
    expect(uriToFilePath(defJump[0]!.uri)).toBe(filePath);
    expect(defJump[0]!.range.start).toEqual({ character: 2, line: 1 });

    // Incremental edit replacing `10` with `"bad"` at line 5, chars 14..16
    cursor = client.diagCursor();
    client.notify('textDocument/didChange', {
      contentChanges: [
        {
          range: {
            end: { character: 16, line: 5 },
            start: { character: 14, line: 5 }
          },
          text: '"bad"'
        }
      ],
      textDocument: { uri, version: 2 }
    });
    const bad = await client.waitForDiagnostics(
      uri,
      ds => ds.some(d => d.code === 'invalid_value'),
      cursor
    );
    expect(bad.diagnostics.some(d => d.code === 'invalid_value')).toBe(true);

    expect(await client.shutdownAndExit()).toBe(0);
  });

  test('reports invalid edl.json and malformed catalogue as errors without misleading hints or warnings', async () => {
    const dir = makeTemp();
    writeFileSync(join(dir, 'edl.json'), '{\n  "entries": ["world.edl"],\n}\n');
    const worldPath = resolve(dir, 'world.edl');
    const worldUri = filePathToUri(worldPath);
    const worldText = 'def p { x: int not null }\nentity a { p { x: 1 } }\n';
    writeFileSync(worldPath, worldText);

    const client = new LspTestClient();
    await client.initialize(dir);

    let cursor = client.diagCursor();
    client.notify('textDocument/didOpen', {
      textDocument: {
        languageId: 'edl',
        text: worldText,
        uri: worldUri,
        version: 1
      }
    });
    const configUri = filePathToUri(join(dir, 'edl.json'));
    const cfgDiags = await client.waitForDiagnostics(configUri, () => true, 0);
    expect(cfgDiags.diagnostics).toMatchObject([
      { code: 'invalid_config', severity: LSP_DIAGNOSTIC_SEVERITY.ERROR }
    ]);
    expect(
      (await client.waitForDiagnostics(worldUri, () => true, cursor))
        .diagnostics
    ).toEqual([]);

    // Fix edl.json to point to a malformed components.json
    writeFileSync(
      join(dir, 'edl.json'),
      JSON.stringify({ catalogue: 'components.json', entries: ['world.edl'] })
    );
    writeFileSync(join(dir, 'components.json'), '{ invalid json');
    cursor = client.diagCursor();
    client.notify('workspace/didChangeWatchedFiles', { changes: [] });
    const catDiags = await client.waitForDiagnostics(
      filePathToUri(join(dir, 'components.json')),
      () => true,
      cursor
    );
    expect(catDiags.diagnostics).toMatchObject([
      { code: 'invalid_catalogue', severity: LSP_DIAGNOSTIC_SEVERITY.ERROR }
    ]);
    expect(
      (await client.waitForDiagnostics(configUri, () => true, cursor))
        .diagnostics
    ).toEqual([]);
    expect(
      (await client.waitForDiagnostics(worldUri, () => true, cursor))
        .diagnostics
    ).toEqual([]);

    expect(await client.shutdownAndExit()).toBe(0);
  });

  test('disambiguates colliding entry labels across configs and discovers configs deeper than 4 levels', async () => {
    const dir = makeTemp();
    mkdirSync(join(dir, 'a'), { recursive: true });
    mkdirSync(join(dir, 'b'), { recursive: true });
    mkdirSync(join(dir, 'p/q/r/s/t'), { recursive: true });

    const sharedPath = resolve(dir, 's.edl');
    const sharedText = [
      'def p { x: int not null }',
      'entity e {',
      '  p { x: "bad" }',
      '  only_a { v: "bad" }',
      '}',
      ''
    ].join('\n');
    writeFileSync(sharedPath, sharedText);
    writeFileSync(
      join(dir, 'a/edl.json'),
      JSON.stringify({ entries: ['main.edl'] })
    );
    writeFileSync(
      join(dir, 'a/main.edl'),
      'def only_a { v: int not null }\ninclude "../s.edl"\n'
    );
    writeFileSync(
      join(dir, 'b/edl.json'),
      JSON.stringify({ entries: ['main.edl'] })
    );
    writeFileSync(join(dir, 'b/main.edl'), 'include "../s.edl"\n');

    // Deeply nested config (5 levels below workspace root) reaching deep_shared.edl
    const deepSharedPath = resolve(dir, 'deep_shared.edl');
    const deepSharedText = 'atom deep_base {}\n';
    writeFileSync(deepSharedPath, deepSharedText);
    writeFileSync(
      join(dir, 'p/q/r/s/t/edl.json'),
      JSON.stringify({ entries: ['main.edl'] })
    );
    writeFileSync(
      join(dir, 'p/q/r/s/t/main.edl'),
      'include "../../../../../deep_shared.edl"\nentity x : deep_base {}\n'
    );

    const client = new LspTestClient();
    await client.initialize(dir);

    const sharedUri = filePathToUri(sharedPath);
    let cursor = client.diagCursor();
    client.notify('textDocument/didOpen', {
      textDocument: {
        languageId: 'edl',
        text: sharedText,
        uri: sharedUri,
        version: 1
      }
    });
    const diags = await client.waitForDiagnostics(
      sharedUri,
      () => true,
      cursor
    );
    const sharedErr = diags.diagnostics.find(
      d => d.code === 'invalid_value' && d.range.start.line === 2
    );
    expect(sharedErr).toBeDefined();
    // Shared by both a/main.edl and b/main.edl -> no partial entry suffix
    expect(sharedErr!.message).not.toContain('(in ');

    const partialErr = diags.diagnostics.find(
      d => d.code === 'invalid_value' && d.range.start.line === 3
    );
    expect(partialErr).toBeDefined();
    expect(partialErr!.message).toContain('(in a/main.edl)');

    // Deeply nested config reaches deep_shared.edl -> no standalone_entry hint
    const deepUri = filePathToUri(deepSharedPath);
    cursor = client.diagCursor();
    client.notify('textDocument/didOpen', {
      textDocument: {
        languageId: 'edl',
        text: deepSharedText,
        uri: deepUri,
        version: 1
      }
    });
    const deepDiags = await client.waitForDiagnostics(
      deepUri,
      () => true,
      cursor
    );
    expect(deepDiags.diagnostics).toEqual([]);

    expect(await client.shutdownAndExit()).toBe(0);
  });

  test('hover lists uncomposed entries and labels def extending catalogue as Component Definition', async () => {
    const dir = makeTemp();
    writeFileSync(
      join(dir, 'components.json'),
      JSON.stringify({
        components: [
          {
            buildable: false,
            columns: [
              {
                case_insensitive: false,
                default: 0,
                index: false,
                name: 'x',
                on_delete: 'restrict',
                optional: false,
                type: 'int',
                unique: false
              }
            ],
            name: 'position',
            play_state: true
          }
        ],
        version: 1
      })
    );
    writeFileSync(
      join(dir, 'edl.json'),
      JSON.stringify({
        catalogue: 'components.json',
        entries: ['a.edl', 'b.edl']
      })
    );
    const sharedPath = resolve(dir, 'shared.edl');
    const sharedText = [
      'def position {',
      '  x: int not null default 0',
      '  z: int default 0',
      '}',
      'entity gate {',
      '  position { x: 1 z: 2 }',
      '}',
      ''
    ].join('\n');
    writeFileSync(sharedPath, sharedText);
    writeFileSync(
      join(dir, 'a.edl'),
      'include "shared.edl"\noverride gate { position { x: 9 } }\n'
    );
    // b.edl overrides x to 7 but fails composition due to an unknown Reference
    writeFileSync(
      join(dir, 'b.edl'),
      'include "shared.edl"\noverride gate { position { x: 7 } }\nentity broken { position { x: $missing.position.x } }\n'
    );

    const client = new LspTestClient();
    await client.initialize(dir);

    const sharedUri = filePathToUri(sharedPath);
    const cursor = client.diagCursor();
    client.notify('textDocument/didOpen', {
      textDocument: {
        languageId: 'edl',
        text: sharedText,
        uri: sharedUri,
        version: 1
      }
    });
    await client.waitForDiagnostics(sharedUri, () => true, cursor);

    // Hover on `x: 1` lists BOTH a.edl (9) and uncomposed b.edl (7)
    const propHover = await client.request<LspHover | null>(
      'textDocument/hover',
      {
        position: { character: 13, line: 5 },
        textDocument: { uri: sharedUri }
      }
    );
    expect(propHover!.contents.value).toContain('a.edl');
    expect(propHover!.contents.value).toContain('`9`');
    expect(propHover!.contents.value).toContain('b.edl');
    expect(propHover!.contents.value).toContain('`7`');
    expect(propHover!.contents.value).toContain('not composed');

    // Hover on component name `position` says Component Definition (def, extending catalogue)
    const compHover = await client.request<LspHover | null>(
      'textDocument/hover',
      {
        position: { character: 4, line: 5 },
        textDocument: { uri: sharedUri }
      }
    );
    expect(compHover!.contents.value).toContain(
      '**Component Definition `position`** (def, extending catalogue)'
    );

    expect(await client.shutdownAndExit()).toBe(0);
  });

  test('completes one-line properties after a completed value, subdirectory includes, and $references with textEdit', async () => {
    const dir = makeTemp();
    cpSync(EXAMPLE_DIR, dir, { recursive: true });
    mkdirSync(join(dir, 'sub'), { recursive: true });
    writeFileSync(join(dir, 'sub/extra.edl'), 'atom extra {}\n');

    const client = new LspTestClient();
    await client.initialize(dir);

    const worldPath = resolve(dir, 'world.edl');
    const worldUri = filePathToUri(worldPath);

    // 1. One-line property completion after `x: 1 ` and `x: 1 y`
    const oneLineText = [
      'include "generated.edl"',
      'entity probe {',
      '  position { x: 1  }',
      '  position { x: 1 y }',
      '  door { target: $north }',
      '}',
      ''
    ].join('\n');
    client.notify('textDocument/didOpen', {
      textDocument: {
        languageId: 'edl',
        text: oneLineText,
        uri: worldUri,
        version: 1
      }
    });

    const afterSpace = await client.request<LspCompletionItem[]>(
      'textDocument/completion',
      {
        position: { character: 18, line: 2 },
        textDocument: { uri: worldUri }
      }
    );
    expect(afterSpace.map(i => i.label)).toContain('y');

    const afterY = await client.request<LspCompletionItem[]>(
      'textDocument/completion',
      {
        position: { character: 19, line: 3 },
        textDocument: { uri: worldUri }
      }
    );
    expect(afterY.map(i => i.label)).toContain('y');

    // 2. Partly typed `$north` reference returns explicit textEdit replacing `$north`
    const refItems = await client.request<LspCompletionItem[]>(
      'textDocument/completion',
      {
        position: { character: 23, line: 4 },
        textDocument: { uri: worldUri }
      }
    );
    const northGateItem = refItems.find(i => i.label === '$north_gate');
    expect(northGateItem).toBeDefined();
    expect(northGateItem!.textEdit).toEqual({
      newText: '$north_gate',
      range: {
        end: { character: 23, line: 4 },
        start: { character: 17, line: 4 }
      }
    });

    // 3. Include completions for `shared:` root and `sub/` subdirectory with textEdit
    const incText = 'include "shared:\ninclude "sub/\n';
    client.notify('textDocument/didChange', {
      contentChanges: [{ text: incText }],
      textDocument: { uri: worldUri, version: 2 }
    });

    const rootIncItems = await client.request<LspCompletionItem[]>(
      'textDocument/completion',
      {
        position: { character: 16, line: 0 },
        textDocument: { uri: worldUri }
      }
    );
    const atomsItem = rootIncItems.find(i => i.label === 'shared:atoms.edl');
    expect(atomsItem).toBeDefined();
    expect(atomsItem!.textEdit).toEqual({
      newText: 'shared:atoms.edl',
      range: {
        end: { character: 16, line: 0 },
        start: { character: 9, line: 0 }
      }
    });

    const subIncItems = await client.request<LspCompletionItem[]>(
      'textDocument/completion',
      {
        position: { character: 13, line: 1 },
        textDocument: { uri: worldUri }
      }
    );
    const extraItem = subIncItems.find(i => i.label === 'sub/extra.edl');
    expect(extraItem).toBeDefined();
    expect(extraItem!.textEdit).toEqual({
      newText: 'sub/extra.edl',
      range: {
        end: { character: 13, line: 1 },
        start: { character: 9, line: 1 }
      }
    });

    expect(await client.shutdownAndExit()).toBe(0);
  });

  test('handles unsaved config/catalogue edits, multi-context completion ranking, and emoji-before-Reference on CRLF lines', async () => {
    const dir = makeTemp();
    const cfgPath = resolve(dir, 'edl.json');
    const catPath = resolve(dir, 'components.json');
    const sharedPath = resolve(dir, 'shared.edl');
    const entryAPath = resolve(dir, 'a.edl');
    const entryBPath = resolve(dir, 'b.edl');

    writeFileSync(
      catPath,
      JSON.stringify({
        components: [
          {
            buildable: false,
            columns: [
              {
                case_insensitive: false,
                default: null,
                index: false,
                name: 'text',
                on_delete: 'restrict',
                optional: true,
                type: 'string',
                unique: false
              },
              {
                case_insensitive: false,
                default: null,
                index: false,
                name: 'target',
                on_delete: 'restrict',
                optional: true,
                type: 'eid',
                unique: false
              }
            ],
            name: 'note',
            play_state: false
          }
        ],
        version: 1
      })
    );
    writeFileSync(
      cfgPath,
      JSON.stringify({
        catalogue: 'components.json',
        entries: ['a.edl', 'b.edl']
      })
    );
    // CRLF line with an emoji (surrogate pair: 2 UTF-16 code units, 1 code point) before `$missing`
    const sharedText =
      'entity anchor {}\r\nentity hero {\r\n  note { text: "😀" target: $missing }\r\n}\r\n';
    writeFileSync(sharedPath, sharedText);
    writeFileSync(
      entryAPath,
      'def only_a { v: int }\ninclude "shared.edl"\nentity a_only {}\n'
    );
    writeFileSync(entryBPath, 'include "shared.edl"\nentity b_only {}\n');

    const client = new LspTestClient();
    const init = await client.initialize(dir);
    expect(init.capabilities.positionEncoding).toBe('utf-16');

    const sharedUri = filePathToUri(sharedPath);
    const catUri = filePathToUri(catPath);
    let cursor = client.diagCursor();
    client.notify('textDocument/didOpen', {
      textDocument: {
        languageId: 'edl',
        text: sharedText,
        uri: sharedUri,
        version: 1
      }
    });
    const crlfDiags = await client.waitForDiagnostics(
      sharedUri,
      ds => ds.some(d => d.code === 'unknown_reference'),
      cursor
    );
    const refErr = crlfDiags.diagnostics.find(
      d => d.code === 'unknown_reference'
    )!;
    // Line 2: `  note { text: "😀" target: $missing }`
    // UTF-16 offset of `$missing`: `  note { text: "` (16) + `😀` (2) + `" target: ` (10) = 28
    expect(refErr.range.start).toEqual({ character: 28, line: 2 });

    // Multi-context completion: `anchor` (in all entries) ranks before `a_only` (only in a.edl)
    const rankedRefs = await client.request<LspCompletionItem[]>(
      'textDocument/completion',
      {
        position: { character: 29, line: 2 },
        textDocument: { uri: sharedUri }
      }
    );
    const anchorIdx = rankedRefs.findIndex(i => i.label === '$anchor');
    const aOnlyIdx = rankedRefs.findIndex(i => i.label === '$a_only');
    expect(anchorIdx).toBeGreaterThanOrEqual(0);
    expect(aOnlyIdx).toBeGreaterThan(anchorIdx);
    expect(rankedRefs[aOnlyIdx]!.detail).toContain('a.edl');

    // Unsaved broken edit to open components.json reports invalid_catalogue and suspends downstream checks
    cursor = client.diagCursor();
    client.notify('textDocument/didOpen', {
      textDocument: {
        languageId: 'json',
        text: '{ broken',
        uri: catUri,
        version: 1
      }
    });
    const catBrokenDiags = await client.waitForDiagnostics(
      catUri,
      () => true,
      cursor
    );
    expect(catBrokenDiags.diagnostics).toMatchObject([
      { code: 'invalid_catalogue' }
    ]);
    expect(
      (await client.waitForDiagnostics(sharedUri, () => true, cursor))
        .diagnostics
    ).toEqual([]);

    cursor = client.diagCursor();
    client.notify('textDocument/didChange', {
      contentChanges: [{ text: readFileSync(catPath, 'utf8') }],
      textDocument: { uri: catUri, version: 2 }
    });
    expect(
      (await client.waitForDiagnostics(catUri, () => true, cursor)).diagnostics
    ).toEqual([]);
    await client.waitForDiagnostics(
      sharedUri,
      ds => ds.some(d => d.code === 'unknown_reference'),
      cursor
    );

    const cfgUri = filePathToUri(cfgPath);
    cursor = client.diagCursor();
    client.notify('textDocument/didOpen', {
      textDocument: { languageId: 'json', text: '{', uri: cfgUri, version: 1 }
    });
    expect(
      (await client.waitForDiagnostics(cfgUri, () => true, cursor)).diagnostics
    ).toMatchObject([{ code: 'invalid_config' }]);
    expect(
      (await client.waitForDiagnostics(sharedUri, () => true, cursor))
        .diagnostics
    ).toEqual([]);
    cursor = client.diagCursor();
    client.notify('textDocument/didChange', {
      contentChanges: [
        {
          text: JSON.stringify({
            catalogue: 'components.json',
            entries: ['b.edl']
          })
        }
      ],
      textDocument: { uri: cfgUri, version: 2 }
    });
    expect(
      (await client.waitForDiagnostics(cfgUri, () => true, cursor)).diagnostics
    ).toEqual([]);
    await client.waitForDiagnostics(
      sharedUri,
      ds => ds.some(d => d.code === 'unknown_reference'),
      cursor
    );
    const refs = await client.request<LspCompletionItem[]>(
      'textDocument/completion',
      { position: { character: 29, line: 2 }, textDocument: { uri: sharedUri } }
    );
    expect(refs.map(item => item.label)).not.toContain('$a_only');
    expect(refs.map(item => item.label)).toContain('$b_only');

    expect(await client.shutdownAndExit()).toBe(0);
  });

  test('adding and removing a workspace folder updates shared files and clears catalogue errors', async () => {
    const dir = makeTemp();
    const other = makeTemp();
    const uri = filePathToUri(join(dir, 'shared.edl'));
    const catalogue = filePathToUri(join(other, 'custom.json'));
    const folder = { name: 'consumer', uri: filePathToUri(other) };
    writeFileSync(
      join(other, 'edl.json'),
      JSON.stringify({
        catalogue: 'custom.json',
        entries: [join(dir, 'shared.edl')]
      })
    );
    writeFileSync(
      join(other, 'custom.json'),
      JSON.stringify({ components: [], extra: true, version: 1 })
    );
    const client = new LspTestClient();
    await client.initialize(dir);
    let cursor = client.diagCursor();
    client.notify('textDocument/didOpen', {
      textDocument: {
        languageId: 'edl',
        text: 'entity gate {}',
        uri,
        version: 1
      }
    });
    await client.waitForDiagnostics(
      uri,
      ds => ds.some(d => d.code === 'standalone_entry'),
      cursor
    );
    cursor = client.diagCursor();
    client.notify('workspace/didChangeWorkspaceFolders', {
      event: { added: [folder], removed: [] }
    });
    const invalid = await client.waitForDiagnostics(
      catalogue,
      () => true,
      cursor
    );
    expect(invalid.diagnostics[0]?.message).toContain('unknown field extra');
    expect(
      (await client.waitForDiagnostics(uri, () => true, cursor)).diagnostics
    ).toEqual([]);
    cursor = client.diagCursor();
    client.notify('workspace/didChangeWorkspaceFolders', {
      event: { added: [], removed: [folder] }
    });
    expect(
      (await client.waitForDiagnostics(catalogue, () => true, cursor))
        .diagnostics
    ).toEqual([]);
    await client.waitForDiagnostics(
      uri,
      ds => ds.some(d => d.code === 'standalone_entry'),
      cursor
    );
    expect(await client.shutdownAndExit()).toBe(0);
  });

  test('merges competing schemas, labels partial completions and recovers each entry independently', async () => {
    const dir = makeTemp();
    const shared = join(dir, 'shared.edl');
    const uri = filePathToUri(shared);
    const a = filePathToUri(join(dir, 'a.edl'));
    const text = 'entity gate { position {  } }\n';

    writeFileSync(
      join(dir, 'edl.json'),
      JSON.stringify({ entries: ['a.edl', 'b.edl'] })
    );
    writeFileSync(shared, text);
    writeFileSync(join(dir, 'a.edl'), positionEntry('alpha'));
    writeFileSync(join(dir, 'b.edl'), positionEntry('beta'));
    const client = new LspTestClient();
    await client.initialize(dir);
    client.notify('textDocument/didOpen', {
      textDocument: { languageId: 'edl', text, uri, version: 1 }
    });
    const suggestions = await client.request<LspCompletionItem[]>(
      'textDocument/completion',
      {
        position: { character: text.indexOf('  }') + 1, line: 0 },
        textDocument: { uri }
      }
    );
    expect(suggestions.map(i => i.label)).toEqual(['shared', 'alpha', 'beta']);
    expect(suggestions[1]?.detail).toContain('a.edl');
    expect(suggestions[2]?.detail).toContain('b.edl');

    let cursor = client.diagCursor();
    const withAlpha = 'entity gate { position { alpha: 1 } }\n';
    client.notify('textDocument/didChange', {
      contentChanges: [{ text: withAlpha }],
      textDocument: { uri, version: 2 }
    });
    const partial = await client.waitForDiagnostics(uri, () => true, cursor);
    expect(partial.diagnostics[0]?.message).toContain('b.edl');
    const locations = await client.request<LspLocation[]>(
      'textDocument/definition',
      {
        position: { character: withAlpha.indexOf('alpha'), line: 0 },
        textDocument: { uri }
      }
    );
    expect(locations.map(l => l.uri)).toEqual([a]);

    cursor = client.diagCursor();
    client.notify('textDocument/didOpen', {
      textDocument: {
        languageId: 'edl',
        text: positionEntry('alpha') + 'entity broken {',
        uri: a,
        version: 1
      }
    });
    expect(
      (await client.waitForDiagnostics(a, () => true, cursor)).diagnostics.map(
        d => d.code
      )
    ).toEqual(['syntax']);
    expect(
      (await client.waitForDiagnostics(uri, () => true, cursor)).diagnostics
    ).toEqual(partial.diagnostics);
    cursor = client.diagCursor();
    client.notify('textDocument/didChange', {
      contentChanges: [
        {
          text:
            positionEntry('alpha') +
            'entity broken { position { alpha: $missing } }'
        }
      ],
      textDocument: { uri: a, version: 2 }
    });
    expect(
      (await client.waitForDiagnostics(a, () => true, cursor)).diagnostics.map(
        d => d.code
      )
    ).toContain('unknown_reference');
    cursor = client.diagCursor();
    client.notify('textDocument/didClose', { textDocument: { uri: a } });
    expect(
      (await client.waitForDiagnostics(a, () => true, cursor)).diagnostics
    ).toEqual([]);
    expect(await client.shutdownAndExit()).toBe(0);
  });

  for (const [encoding, width] of [
    [LSP_UTF8, 4],
    ['utf-16', 2],
    ['utf-32', 1]
  ] as const) {
    test(`negotiates ${encoding} for CRLF diagnostics, incremental edits and navigation`, async () => {
      const dir = makeTemp();
      const uri = filePathToUri(join(dir, 'world.edl'));
      const client = new LspTestClient();
      const init = await client.initialize(dir, [encoding, 'utf-16']);
      expect(init.capabilities.positionEncoding).toBe(encoding);
      const prefix = 'entity a { c { name: "';
      const tail = '" x: ';
      const text = `entity target {}\r\n${prefix}😀${tail}$missing } }\r\n`;
      const start = { character: prefix.length + width + tail.length, line: 1 };
      let cursor = client.diagCursor();
      client.notify('textDocument/didOpen', {
        textDocument: { languageId: 'edl', text, uri, version: 1 }
      });
      const diags = await client.waitForDiagnostics(uri, () => true, cursor);
      expect(
        diags.diagnostics.find(d => d.code === 'unknown_reference')?.range.start
      ).toEqual(start);
      cursor = client.diagCursor();
      client.notify('textDocument/didChange', {
        contentChanges: [
          {
            range: { end: { character: start.character + 8, line: 1 }, start },
            text: '$target'
          }
        ],
        textDocument: { uri, version: 2 }
      });
      const fixed = await client.waitForDiagnostics(uri, () => true, cursor);
      expect(fixed.diagnostics.filter(d => d.severity === 1)).toEqual([]);
      const locations = await client.request<LspLocation[]>(
        'textDocument/definition',
        {
          position: { character: start.character + 1, line: 1 },
          textDocument: { uri }
        }
      );
      expect(locations[0]?.range.start).toEqual({ character: 7, line: 0 });
      const refs = await client.request<LspLocation[]>(
        'textDocument/references',
        {
          context: { includeDeclaration: false },
          position: { character: 8, line: 0 },
          textDocument: { uri }
        }
      );
      // Find references selects the name after the dollar sign.
      expect(refs[0]?.range.start).toEqual({
        ...start,
        character: start.character + 1
      });
      expect(await client.shutdownAndExit()).toBe(0);
    });
  }
  test('completes inherited Components and properties while typing a Reference', async () => {
    const dir = makeTemp();
    const client = new LspTestClient();
    await client.initialize(dir);
    const uri = filePathToUri(join(dir, 'world.edl'));
    const prefix = [
      'def position { x: int }',
      'def link { target: eid }',
      'atom base { position { x: 1 } }',
      'atom derived : base {}',
      'entity gate : derived {}',
      'entity user { link { target: '
    ];
    client.notify('textDocument/didOpen', {
      textDocument: { languageId: 'edl', text: '', uri, version: 1 }
    });
    let version = 1;
    for (const [ref, label] of [
      ['$gate.', 'position'],
      ['$gate.po', 'position'],
      ['$gate.position.', 'x']
    ] as const) {
      const text = prefix.join('\n') + ref;
      client.notify('textDocument/didChange', {
        contentChanges: [{ text }],
        textDocument: { uri, version: ++version }
      });
      const items = await client.request<LspCompletionItem[]>(
        'textDocument/completion',
        {
          position: { character: prefix[5]!.length + ref.length, line: 5 },
          textDocument: { uri }
        }
      );
      expect(items.map(item => item.label)).toEqual([label]);
    }
    expect(await client.shutdownAndExit()).toBe(0);
  });

  test('retains config errors across client URI spellings and clears missing entries on buffer open', async () => {
    const dir = join(makeTemp(), '@game');
    mkdirSync(dir);
    const path = join(dir, 'edl.json');
    const uri = filePathToUri(path).replace('@', '%40');
    writeFileSync(path, '{');
    const client = new LspTestClient();
    await client.initialize(dir);
    await client.waitForDiagnostics(filePathToUri(path), () => true, 0);
    for (const method of ['didOpen', 'didClose']) {
      const cursor = client.diagCursor();
      client.notify('textDocument/' + method, {
        textDocument: { languageId: 'json', text: '{', uri, version: 1 }
      });
      await client.request('textDocument/documentSymbol', {
        textDocument: { uri }
      });
      expect(client.diagnosticsSince(cursor).at(-1)?.diagnostics[0]?.code).toBe(
        'invalid_config'
      );
    }
    let cursor = client.diagCursor();
    client.notify('textDocument/didOpen', {
      textDocument: {
        languageId: 'json',
        text: JSON.stringify({ entries: ['missing.edl'] }),
        uri,
        version: 2
      }
    });
    const missing = await client.waitForDiagnostics(uri, () => true, cursor);
    expect(missing.diagnostics[0]?.message).toContain('missing.edl');
    cursor = client.diagCursor();
    client.notify('textDocument/didOpen', {
      textDocument: {
        languageId: 'edl',
        text: 'entity a {}',
        uri: filePathToUri(join(dir, 'missing.edl')),
        version: 1
      }
    });
    expect(
      (await client.waitForDiagnostics(uri, () => true, cursor)).diagnostics
    ).toEqual([]);
    expect(await client.shutdownAndExit()).toBe(0);
  });

  test('suspends standalone errors on an external Override while its project is invalid', async () => {
    const dir = makeTemp();
    mkdirSync(join(dir, 'game'));
    const cfg = join(dir, 'game/edl.json');
    writeFileSync(cfg, JSON.stringify({ entries: ['world.edl'] }));
    writeFileSync(
      join(dir, 'game/world.edl'),
      'entity a {}\ninclude "../shared.edl"'
    );
    const uri = filePathToUri(join(dir, 'shared.edl'));
    const client = new LspTestClient();
    await client.initialize(dir);
    client.notify('textDocument/didOpen', {
      textDocument: {
        languageId: 'edl',
        text: 'override a {}',
        uri,
        version: 1
      }
    });
    expect(
      (await client.waitForDiagnostics(uri, () => true, 0)).diagnostics
    ).toEqual([]);
    let cursor = client.diagCursor();
    client.notify('textDocument/didOpen', {
      textDocument: {
        languageId: 'json',
        text: '{',
        uri: filePathToUri(cfg),
        version: 1
      }
    });
    expect(
      (await client.waitForDiagnostics(uri, () => true, cursor)).diagnostics
    ).toEqual([]);
    cursor = client.diagCursor();
    client.notify('textDocument/didChange', {
      contentChanges: [{ text: 'override a {' }],
      textDocument: { uri, version: 2 }
    });
    expect(
      (
        await client.waitForDiagnostics(uri, () => true, cursor)
      ).diagnostics.map(d => d.code)
    ).toEqual(['syntax']);
    expect(await client.shutdownAndExit()).toBe(0);
  });

  test('counts entry keys when nested projects share the same entry file', async () => {
    const dir = makeTemp();
    mkdirSync(join(dir, 'game'));
    writeFileSync(
      join(dir, 'edl.json'),
      JSON.stringify({ entries: ['world.edl', 'game/world.edl'] })
    );
    writeFileSync(
      join(dir, 'game/edl.json'),
      JSON.stringify({ entries: ['world.edl'] })
    );
    writeFileSync(join(dir, 'world.edl'), 'include "shared.edl"');
    writeFileSync(join(dir, 'game/world.edl'), 'include "../shared.edl"');
    const client = new LspTestClient();
    await client.initialize(dir);
    const uri = filePathToUri(join(dir, 'shared.edl'));
    client.notify('textDocument/didOpen', {
      textDocument: {
        languageId: 'edl',
        text: 'def position { x: int }\nentity a {  }',
        uri,
        version: 1
      }
    });
    const items = await client.request<LspCompletionItem[]>(
      'textDocument/completion',
      { position: { character: 11, line: 1 }, textDocument: { uri } }
    );
    expect(items.find(i => i.label === 'position')?.sortText).toBe(
      '0_position'
    );
    expect(await client.shutdownAndExit()).toBe(0);
  });
});
