import type { Readable, Writable } from 'node:stream';

import {
  provideCompletion,
  provideDefinition,
  provideDocumentSymbols,
  provideFormatting,
  provideHover,
  provideReferences
} from './features';
import { uriToFilePath } from './positions';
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
  type LspFormattingParams,
  type LspInitializeParams,
  type LspReferenceParams,
  type LspTextDocumentPositionParams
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
  positionEncoding: 'utf-16',
  referencesProvider: true,
  textDocumentSync: {
    change: 2, // Incremental
    openClose: true,
    save: { includeText: true }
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

  const publishDiagnosticsForUri = (uri: string, filePath: string) => {
    const diagnostics = workspace.computeDiagnostics(filePath);
    sendNotification('textDocument/publishDiagnostics', {
      diagnostics,
      uri
    });
  };

  const publishAllOpenDiagnostics = () => {
    for (const open of workspace.getOpenDocuments()) {
      publishDiagnosticsForUri(open.uri, open.path);
    }
  };

  const handleRequest = (req: JsonRpcRequest) => {
    const { id, method, params } = req;

    try {
      switch (method) {
        case 'initialize': {
          const init = (params ?? {}) as LspInitializeParams;
          const roots: string[] = [];
          if (init.workspaceFolders) {
            for (const folder of init.workspaceFolders) {
              const p = uriToFilePath(folder.uri);
              if (p) {
                roots.push(p);
              }
            }
          }
          if (roots.length === 0 && init.rootUri) {
            const p = uriToFilePath(init.rootUri);
            if (p) {
              roots.push(p);
            }
          }
          if (roots.length === 0 && init.rootPath) {
            roots.push(init.rootPath);
          }
          workspace.setWorkspaceRoots(roots);
          sendResult(id, {
            capabilities: SERVER_CAPABILITIES,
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
          sendResult(id, provideDefinition(workspace, filePath, p.position));
          return;
        }

        case 'textDocument/hover': {
          const p = params as LspTextDocumentPositionParams;
          const filePath = uriToFilePath(p.textDocument.uri);
          if (!filePath) {
            sendResult(id, null);
            return;
          }
          sendResult(id, provideHover(workspace, filePath, p.position));
          return;
        }

        case 'textDocument/completion': {
          const p = params as LspTextDocumentPositionParams;
          const filePath = uriToFilePath(p.textDocument.uri);
          if (!filePath) {
            sendResult(id, []);
            return;
          }
          sendResult(id, provideCompletion(workspace, filePath, p.position));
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
              p.position,
              Boolean(p.context?.includeDeclaration)
            )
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
          sendResult(id, doc ? provideDocumentSymbols(doc) : []);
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
            text !== undefined ? provideFormatting(text, filePath) : []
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
      case '$/cancelRequest':
      case '$/setTrace':
        return;

      case 'exit': {
        finish(shutdownRequested ? 0 : 1);
        return;
      }

      case 'textDocument/didOpen': {
        const p = params as LspDidOpenParams;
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
          p.contentChanges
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
        // Clear diagnostics on closed document, then refresh remaining open docs.
        sendNotification('textDocument/publishDiagnostics', {
          diagnostics: [],
          uri: p.textDocument.uri
        });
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
