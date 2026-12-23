import type { Readable, Writable } from 'node:stream';

import {
  provideCompletion,
  provideDefinition,
  provideDocumentSymbols,
  provideFormatting,
  provideHover,
  provideReferences
} from './features';
import {
  LSP_UTF8,
  computeLineStarts,
  convertPosition,
  filePathToUri,
  uriToFilePath,
  type PositionEncoding
} from './positions';
import {
  JSON_RPC_ERRORS,
  type JsonRpcId,
  type JsonRpcMessage,
  type JsonRpcNotification,
  type JsonRpcRequest,
  type LspDidChangeParams,
  type LspDidCloseParams,
  type LspDidOpenParams,
  type LspDidSaveParams,
  type LspDocumentSymbol,
  type LspFormattingParams,
  type LspInitializeParams,
  type LspLocation,
  type LspRange,
  type LspReferenceParams,
  type LspTextDocumentPositionParams,
  type LspWorkspaceFolder
} from './protocol';
import { createLspTransport, type LspTransport } from './transport';
import { EdlWorkspace } from './workspace';

export type LspServerOptions = {
  input?: Readable;
  onExit?: (code: number) => void;
  output?: Writable;
};

export type LspServer = {
  dispose: () => void;
};

const isRequest = (msg: JsonRpcMessage): msg is JsonRpcRequest =>
  'id' in msg && 'method' in msg;

const isNotification = (msg: JsonRpcMessage): msg is JsonRpcNotification =>
  !('id' in msg) && 'method' in msg;

const SERVER_CAPABILITIES = {
  completionProvider: {
    triggerCharacters: ['.', '$', ':', '"', "'"]
  },
  definitionProvider: true,
  documentFormattingProvider: true,
  documentSymbolProvider: true,
  hoverProvider: true,
  referencesProvider: true,
  textDocumentSync: {
    change: 2, // Incremental
    openClose: true,
    save: { includeText: true }
  },
  workspace: {
    workspaceFolders: { changeNotifications: true, supported: true }
  }
};

/**
 * Starts an EDL Language Server over `input`/`output` (defaulting to
 * `process.stdin` / `process.stdout`).
 */
export const createLspServer = (options: LspServerOptions = {}): LspServer => {
  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stdout;
  const workspace = new EdlWorkspace();
  let shutdownRequested = false;
  let exited = false;
  const transportRef: { current?: LspTransport } = {};

  const sendResult = (id: JsonRpcId, result: unknown) => {
    transportRef.current?.send({ id, jsonrpc: '2.0', result });
  };

  const sendError = (id: JsonRpcId | null, code: number, message: string) => {
    transportRef.current?.send({
      error: { code, message },
      id,
      jsonrpc: '2.0'
    });
  };

  const sendNotification = (method: string, params: unknown) => {
    transportRef.current?.send({ jsonrpc: '2.0', method, params });
  };

  let encoding: PositionEncoding = 'utf-16';
  let projectBuffers = false;
  let lastCatalogues = '';
  const roots = new Set<string>();
  const auxiliary = new Set<string>();
  let published = new Set<string>();

  // Cache line starts for the duration of one request or diagnostic refresh.
  const documents = new Map<string, { starts: number[]; text: string }>();
  const wireRange = (path: string, range: LspRange): LspRange => {
    if (encoding === 'utf-16') {
      return range;
    }
    let doc = documents.get(path);
    if (!doc) {
      const text = workspace.tryReadFile(path);
      if (text === undefined) {
        return range;
      }
      doc = { starts: computeLineStarts(text), text };
      documents.set(path, doc);
    }
    return {
      end: convertPosition(doc.text, range.end, 'utf-16', encoding, doc.starts),
      start: convertPosition(
        doc.text,
        range.start,
        'utf-16',
        encoding,
        doc.starts
      )
    };
  };
  const wireLocation = (loc: LspLocation): LspLocation => {
    const path = uriToFilePath(loc.uri);
    return path ? { range: wireRange(path, loc.range), uri: loc.uri } : loc;
  };
  const requestPosition = (
    path: string,
    params: LspTextDocumentPositionParams
  ) =>
    encoding === 'utf-16'
      ? params.position
      : convertPosition(
          workspace.tryReadFile(path) ?? '',
          params.position,
          encoding,
          'utf-16'
        );

  const publishAllOpenDiagnostics = () => {
    documents.clear();
    const { catalogues, diagnostics } = workspace.projectInputs();
    if (projectBuffers) {
      const uris = [...catalogues].sort().map(filePathToUri);
      const key = JSON.stringify(uris);
      if (key !== lastCatalogues) {
        lastCatalogues = key;
        sendNotification('edl/catalogues', { uris });
      }
    }
    const open = new Map(
      workspace.getOpenDocuments().map(doc => [doc.path, doc.uri])
    );
    for (const [path, uri] of open) {
      if (!auxiliary.has(uri) && !diagnostics.has(path)) {
        diagnostics.set(path, workspace.computeDiagnostics(path));
      }
    }
    // Clients may normalise distinct URI spellings to one document. Clear the
    // previous spelling before publishing its replacement.
    for (const uri of published) {
      const path = uriToFilePath(uri);
      if (
        !path ||
        !diagnostics.has(path) ||
        (open.get(path) ?? filePathToUri(path)) !== uri
      ) {
        sendNotification('textDocument/publishDiagnostics', {
          diagnostics: [],
          uri
        });
      }
    }
    const next = new Set<string>();
    for (const [path, items] of diagnostics) {
      const uri = open.get(path) ?? filePathToUri(path);
      if (!items.length && !open.has(path) && !published.has(uri)) {
        continue;
      }
      for (const item of items) {
        item.range = wireRange(path, item.range);
        for (const related of item.relatedInformation ?? []) {
          related.location = wireLocation(related.location);
        }
      }
      sendNotification('textDocument/publishDiagnostics', {
        diagnostics: items,
        uri
      });
      if (items.length || open.has(path)) {
        next.add(uri);
      }
    }
    published = next;
  };

  const handleRequest = (req: JsonRpcRequest) => {
    documents.clear();
    const { id, method, params } = req;

    try {
      switch (method) {
        case 'initialize': {
          const init = (params ?? {}) as LspInitializeParams;
          encoding =
            init.capabilities?.general?.positionEncodings?.find(
              (value): value is PositionEncoding =>
                value === 'utf-16' || value === LSP_UTF8 || value === 'utf-32'
            ) ?? 'utf-16';
          projectBuffers =
            init.initializationOptions?.edlProjectBuffers === true;
          if (init.workspaceFolders) {
            for (const folder of init.workspaceFolders) {
              const p = uriToFilePath(folder.uri);
              if (p) {
                roots.add(p);
              }
            }
          }
          if (roots.size === 0 && init.rootUri) {
            const p = uriToFilePath(init.rootUri);
            if (p) {
              roots.add(p);
            }
          }
          if (roots.size === 0 && init.rootPath) {
            roots.add(init.rootPath);
          }
          workspace.setWorkspaceRoots([...roots]);
          sendResult(id, {
            capabilities: {
              ...SERVER_CAPABILITIES,
              positionEncoding: encoding
            },
            serverInfo: {
              name: 'edl-lsp'
            }
          });
          return;
        }

        case 'shutdown': {
          shutdownRequested = true;
          sendResult(id, null);
          return;
        }

        case 'textDocument/definition': {
          const p = params as LspTextDocumentPositionParams;
          const filePath = uriToFilePath(p.textDocument.uri);
          if (!filePath) {
            sendResult(id, []);
            return;
          }
          sendResult(
            id,
            provideDefinition(
              workspace,
              filePath,
              requestPosition(filePath, p)
            ).map(wireLocation)
          );
          return;
        }

        case 'textDocument/hover': {
          const p = params as LspTextDocumentPositionParams;
          const filePath = uriToFilePath(p.textDocument.uri);
          if (!filePath) {
            sendResult(id, null);
            return;
          }
          const hover = provideHover(
            workspace,
            filePath,
            requestPosition(filePath, p)
          );
          if (hover?.range) {
            hover.range = wireRange(filePath, hover.range);
          }
          sendResult(id, hover);
          return;
        }

        case 'textDocument/completion': {
          const p = params as LspTextDocumentPositionParams;
          const filePath = uriToFilePath(p.textDocument.uri);
          if (!filePath) {
            sendResult(id, []);
            return;
          }
          const items = provideCompletion(
            workspace,
            filePath,
            requestPosition(filePath, p)
          );
          for (const item of items) {
            if (item.textEdit) {
              item.textEdit.range = wireRange(filePath, item.textEdit.range);
            }
          }
          sendResult(id, items);
          return;
        }

        case 'textDocument/references': {
          const p = params as LspReferenceParams;
          const filePath = uriToFilePath(p.textDocument.uri);
          if (!filePath) {
            sendResult(id, []);
            return;
          }
          sendResult(
            id,
            provideReferences(
              workspace,
              filePath,
              requestPosition(filePath, p),
              Boolean(p.context?.includeDeclaration)
            ).map(wireLocation)
          );
          return;
        }

        case 'textDocument/documentSymbol': {
          const p = params as { textDocument: { uri: string } };
          const filePath = uriToFilePath(p.textDocument.uri);
          if (!filePath) {
            sendResult(id, []);
            return;
          }
          const doc = workspace.getTolerantDocument(filePath);
          const symbols = doc ? provideDocumentSymbols(doc) : [];
          const convertSymbol = (symbol: LspDocumentSymbol) => {
            symbol.range = wireRange(filePath, symbol.range);
            symbol.selectionRange = wireRange(filePath, symbol.selectionRange);
            symbol.children?.forEach(convertSymbol);
          };
          symbols.forEach(convertSymbol);
          sendResult(id, symbols);
          return;
        }

        case 'textDocument/formatting': {
          const p = params as LspFormattingParams;
          const filePath = uriToFilePath(p.textDocument.uri);
          if (!filePath) {
            sendResult(id, []);
            return;
          }
          const text = workspace.tryReadFile(filePath);
          sendResult(
            id,
            text !== undefined
              ? provideFormatting(text, filePath).map(edit => ({
                  ...edit,
                  range: wireRange(filePath, edit.range)
                }))
              : []
          );
          return;
        }

        default: {
          sendError(
            id,
            JSON_RPC_ERRORS.METHOD_NOT_FOUND,
            `Method not supported: ${method}`
          );
          return;
        }
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      sendError(id, JSON_RPC_ERRORS.INTERNAL_ERROR, message);
    }
  };

  const finish = (code: number) => {
    if (exited) {
      return;
    }
    exited = true;
    transportRef.current?.close();
    options.onExit?.(code);
  };

  const handleNotification = (notif: JsonRpcNotification) => {
    const { method, params } = notif;
    switch (method) {
      case 'initialized':
        publishAllOpenDiagnostics();
        return;
      case 'workspace/didChangeWorkspaceFolders': {
        const { event } = params as {
          event: { added: LspWorkspaceFolder[]; removed: LspWorkspaceFolder[] };
        };
        for (const folder of event.removed) {
          const path = uriToFilePath(folder.uri);
          if (path) {
            roots.delete(path);
          }
        }
        for (const folder of event.added) {
          const path = uriToFilePath(folder.uri);
          if (path) {
            roots.add(path);
          }
        }
        workspace.setWorkspaceRoots([...roots]);
        publishAllOpenDiagnostics();
        return;
      }
      case '$/cancelRequest':
      case '$/setTrace':
        return;

      case 'exit': {
        finish(shutdownRequested ? 0 : 1);
        return;
      }

      case 'textDocument/didOpen': {
        const p = params as LspDidOpenParams;
        if (p.textDocument.languageId !== 'edl') {
          auxiliary.add(p.textDocument.uri);
        }
        workspace.didOpen(
          p.textDocument.uri,
          p.textDocument.text,
          p.textDocument.version
        );
        publishAllOpenDiagnostics();
        return;
      }

      case 'textDocument/didChange': {
        const p = params as LspDidChangeParams;
        workspace.didChange(
          p.textDocument.uri,
          p.textDocument.version,
          p.contentChanges,
          encoding
        );
        publishAllOpenDiagnostics();
        return;
      }

      case 'textDocument/didSave': {
        const p = params as LspDidSaveParams;
        workspace.didSave(p.textDocument.uri, p.text);
        publishAllOpenDiagnostics();
        return;
      }

      case 'textDocument/didClose': {
        const p = params as LspDidCloseParams;
        workspace.didClose(p.textDocument.uri);
        auxiliary.delete(p.textDocument.uri);
        publishAllOpenDiagnostics();
        return;
      }

      case 'workspace/didChangeWatchedFiles': {
        workspace.invalidateConfigCache();
        publishAllOpenDiagnostics();
        return;
      }

      default:
        return;
    }
  };

  transportRef.current = createLspTransport(
    input,
    output,
    message => {
      if (isRequest(message)) {
        handleRequest(message);
      } else if (isNotification(message)) {
        handleNotification(message);
      }
    },
    error => {
      sendError(null, JSON_RPC_ERRORS.PARSE_ERROR, error.message);
    },
    () => {
      finish(shutdownRequested ? 0 : 1);
    }
  );

  return {
    dispose: () => {
      transportRef.current?.close();
    }
  };
};

/**
 * Starts the EDL Language Server over `process.stdin` / `process.stdout` and
 * exits the process when the client sends `exit` or closes stdin.
 */
export const startLspServer = (): LspServer =>
  createLspServer({
    input: process.stdin,
    onExit: code => {
      process.exit(code);
    },
    output: process.stdout
  });
