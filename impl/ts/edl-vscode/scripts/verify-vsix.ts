#!/usr/bin/env bun
/* eslint-disable no-console */
import { spawnSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { EXT_ROOT } from './build';
import { vsixFileName } from './package-vsix';
import { readZip } from './zip';

const REPO_ROOT = resolve(EXT_ROOT, '../../..');

const REQUIRED_FILES = [
  '[Content_Types].xml',
  'extension.vsixmanifest',
  'extension/package.json',
  'extension/README.md',
  'extension/LICENSE.txt',
  'extension/language-configuration.json',
  'extension/syntaxes/edl.tmLanguage.json',
  'extension/dist/extension.js',
  'extension/dist/server.js'
] as const;

const lspFrame = (msg: object): string => {
  const body = JSON.stringify(msg);
  return `Content-Length: ${Buffer.byteLength(body, 'utf8')}\r\n\r\n${body}`;
};

/**
 * Verifies a built `.vsix` archive: required entries, manifest/version parity,
 * zero workspace or local path leaks, valid grammar JSON, clean CJS extension
 * loading, and a live stdio walk on `examples/edl` using the bundled server.js.
 */
export const verifyVsix = (
  vsixPath: string
): { errors: string[]; ok: boolean } => {
  const errors: string[] = [];
  const check = (ok: boolean, label: string) => {
    console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}`);
    if (!ok) {
      errors.push(label);
    }
  };

  const expectedVersion = (
    JSON.parse(readFileSync(join(EXT_ROOT, 'package.json'), 'utf8')) as {
      version: string;
    }
  ).version;

  const files = readZip(readFileSync(vsixPath));
  const actualNames = [...files.keys()].sort();
  const expectedNames = [...REQUIRED_FILES].sort();
  check(
    JSON.stringify(actualNames) === JSON.stringify(expectedNames),
    `vsix contains exact required file set (${actualNames.length} entries)`
  );

  const manifestText =
    files.get('extension/package.json')?.toString('utf8') ?? '';
  const vsixManifestText =
    files.get('extension.vsixmanifest')?.toString('utf8') ?? '';
  const manifest = JSON.parse(manifestText) as {
    dependencies?: Record<string, string>;
    main?: string;
    name?: string;
    version?: string;
  };
  check(
    manifest.name === 'edl-vscode' &&
      manifest.version === expectedVersion &&
      manifest.main === './dist/extension.js' &&
      manifest.dependencies === undefined,
    `extension/package.json names edl-vscode@${expectedVersion} with zero runtime dependencies`
  );
  check(
    vsixManifestText.includes(`Id="edl-vscode"`) &&
      vsixManifestText.includes(`Version="${expectedVersion}"`),
    `extension.vsixmanifest matches edl-vscode@${expectedVersion}`
  );

  const grammar = JSON.parse(
    files.get('extension/syntaxes/edl.tmLanguage.json')?.toString('utf8') ??
      '{}'
  ) as { scopeName?: string };
  const langConfig = JSON.parse(
    files.get('extension/language-configuration.json')?.toString('utf8') ?? '{}'
  ) as { comments?: { lineComment?: string } };
  check(
    grammar.scopeName === 'source.edl' &&
      langConfig.comments?.lineComment === '#',
    'grammar and language-configuration.json are valid'
  );

  const leakPattern = /"workspace:|\/Users\/|\/home\/|impl\/(ts|elixir)\//;
  const leakingFiles = [...files.entries()]
    .filter(([name]) => /\.(js|json|xml)$/.test(name))
    .filter(([, data]) => leakPattern.test(data.toString('utf8')))
    .map(([name]) => name);
  check(
    leakingFiles.length === 0,
    `no workspace or local path leaks (${leakingFiles.join(', ') || 'clean'})`
  );

  // Extract outside the workspace and exercise both bundled JS files under Node.js.
  const scratch = mkdtempSync(join(tmpdir(), 'edl-vsix-verify-'));
  try {
    for (const [name, data] of files) {
      const dest = join(scratch, name);
      mkdirSync(dirname(dest), { recursive: true });
      writeFileSync(dest, data);
    }

    // 1. Verify bundled extension.js loads cleanly in Node with a stubbed vscode module.
    const extCheck = spawnSync(
      'node',
      [
        '-e',
        `
const Module = require('node:module');
const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === 'vscode') {
    const stubClass = class {};
    return new Proxy(
      {
        version: '1.85.0',
        workspace: { createFileSystemWatcher: () => ({ dispose() {} }) },
        window: { createOutputChannel: () => ({ appendLine() {}, dispose() {} }) }
      },
      {
        get(target, prop) {
          if (prop in target) return target[prop];
          return stubClass;
        }
      }
    );
  }
  return origLoad.apply(this, arguments);
};
const ext = require(${JSON.stringify(join(scratch, 'extension/dist/extension.js'))});
if (typeof ext.activate !== 'function' || typeof ext.deactivate !== 'function') {
  throw new Error('extension.js missing activate/deactivate exports');
}
console.log('extension exports ok');
`
      ],
      { cwd: scratch, encoding: 'utf8' }
    );
    check(
      extCheck.status === 0 && extCheck.stdout.includes('extension exports ok'),
      `bundled extension/dist/extension.js loads cleanly in Node.js${extCheck.status === 0 ? '' : `: ${extCheck.stderr}`}`
    );

    // 2. Drive bundled extension/dist/server.js over stdio against examples/edl!
    const exampleDir = join(REPO_ROOT, 'examples/edl');
    const worldPath = join(exampleDir, 'world.edl');
    const worldUri = pathToFileURL(worldPath).href;
    const worldText = readFileSync(worldPath, 'utf8');
    const serverPath = join(scratch, 'extension/dist/server.js');
    const input =
      lspFrame({
        id: 1,
        jsonrpc: '2.0',
        method: 'initialize',
        params: {
          rootUri: pathToFileURL(exampleDir).href,
          workspaceFolders: [
            { name: 'edl', uri: pathToFileURL(exampleDir).href }
          ]
        }
      }) +
      lspFrame({ jsonrpc: '2.0', method: 'initialized', params: {} }) +
      lspFrame({
        jsonrpc: '2.0',
        method: 'textDocument/didOpen',
        params: {
          textDocument: {
            languageId: 'edl',
            text: worldText,
            uri: worldUri,
            version: 1
          }
        }
      }) +
      lspFrame({
        id: 2,
        jsonrpc: '2.0',
        method: 'textDocument/definition',
        params: {
          position: { character: 13, line: 5 },
          textDocument: { uri: worldUri }
        }
      }) +
      lspFrame({ id: 3, jsonrpc: '2.0', method: 'shutdown', params: null }) +
      lspFrame({ jsonrpc: '2.0', method: 'exit' });

    const serverRun = spawnSync('node', [serverPath], {
      cwd: scratch,
      encoding: 'utf8',
      input
    });
    const out = serverRun.stdout ?? '';
    check(
      serverRun.status === 0 &&
        out.includes('"name":"edl-lsp"') &&
        out.includes('generated.edl'),
      `bundled extension/dist/server.js runs standalone over stdio and resolves examples/edl definitions${serverRun.status === 0 ? '' : `: ${serverRun.stderr}`}`
    );
  } finally {
    rmSync(scratch, { force: true, recursive: true });
  }

  return { errors, ok: errors.length === 0 };
};

if (import.meta.main) {
  const pkg = JSON.parse(
    readFileSync(join(EXT_ROOT, 'package.json'), 'utf8')
  ) as { version: string };
  const target = resolve(
    process.argv[2] ?? join(REPO_ROOT, 'dist/vscode', vsixFileName(pkg.version))
  );
  const result = verifyVsix(target);
  process.exit(result.ok ? 0 : 1);
}
