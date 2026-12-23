// Minimal LSP 3.17 and JSON-RPC 2.0 types used by `edl lsp`.

export type JsonRpcId = number | string;

export type JsonRpcRequest = {
  id: JsonRpcId;
  jsonrpc: '2.0';
  method: string;
  params?: unknown;
};

export type JsonRpcNotification = {
  jsonrpc: '2.0';
  method: string;
  params?: unknown;
};

export type JsonRpcError = {
  code: number;
  data?: unknown;
  message: string;
};

export type JsonRpcResponse = {
  error?: JsonRpcError;
  id: JsonRpcId | null;
  jsonrpc: '2.0';
  result?: unknown;
};

export type JsonRpcMessage =
  JsonRpcNotification | JsonRpcRequest | JsonRpcResponse;

export const JSON_RPC_ERRORS = {
  INTERNAL_ERROR: -32_603,
  INVALID_PARAMS: -32_602,
  INVALID_REQUEST: -32_600,
  METHOD_NOT_FOUND: -32_601,
  PARSE_ERROR: -32_700,
  SERVER_NOT_INITIALIZED: -32_002
} as const;

export type LspPosition = {
  /** 0-based character offset in the negotiated encoding (UTF-16 internally) */
  character: number;
  /** 0-based line number */
  line: number;
};

export type LspRange = {
  end: LspPosition;
  start: LspPosition;
};

export type LspLocation = {
  range: LspRange;
  uri: string;
};

export const LSP_DIAGNOSTIC_SEVERITY = {
  ERROR: 1,
  HINT: 4,
  INFORMATION: 3,
  WARNING: 2
} as const;

export type LspDiagnosticRelatedInformation = {
  location: LspLocation;
  message: string;
};

export type LspDiagnostic = {
  code?: string;
  message: string;
  range: LspRange;
  relatedInformation?: LspDiagnosticRelatedInformation[];
  severity?: number;
  source?: string;
};

export type LspMarkupContent = {
  kind: 'markdown' | 'plaintext';
  value: string;
};

export type LspHover = {
  contents: LspMarkupContent;
  range?: LspRange;
};

export const LSP_COMPLETION_ITEM_KIND = {
  CLASS: 7,
  FIELD: 5,
  FILE: 17,
  KEYWORD: 14,
  MODULE: 9,
  PROPERTY: 10,
  REFERENCE: 18,
  STRUCT: 22,
  TYPE_PARAMETER: 25,
  VALUE: 12
} as const;

export type LspCompletionItem = {
  detail?: string;
  documentation?: LspMarkupContent | string;
  filterText?: string;
  insertText?: string;
  kind?: number;
  label: string;
  sortText?: string;
  textEdit?: LspTextEdit;
};

export const LSP_SYMBOL_KIND = {
  CLASS: 5,
  FIELD: 8,
  FILE: 1,
  NAMESPACE: 3,
  OBJECT: 19,
  PROPERTY: 7,
  STRUCT: 23
} as const;

export type LspDocumentSymbol = {
  children?: LspDocumentSymbol[];
  detail?: string;
  kind: number;
  name: string;
  range: LspRange;
  selectionRange: LspRange;
};

export type LspTextEdit = {
  newText: string;
  range: LspRange;
};

export type LspWorkspaceFolder = {
  name: string;
  uri: string;
};

export type LspInitializeParams = {
  capabilities?: { general?: { positionEncodings?: string[] } };
  initializationOptions?: { edlProjectBuffers?: boolean };
  rootPath?: string | null;
  rootUri?: string | null;
  workspaceFolders?: LspWorkspaceFolder[] | null;
};

export type LspTextDocumentIdentifier = {
  uri: string;
};

export type LspVersionedTextDocumentIdentifier = {
  uri: string;
  version: number;
};

export type LspTextDocumentItem = {
  languageId: string;
  text: string;
  uri: string;
  version: number;
};

export type LspTextDocumentPositionParams = {
  position: LspPosition;
  textDocument: LspTextDocumentIdentifier;
};

export type LspReferenceParams = LspTextDocumentPositionParams & {
  context: { includeDeclaration: boolean };
};

export type LspDidOpenParams = {
  textDocument: LspTextDocumentItem;
};

export type LspContentChangeEvent = {
  range?: LspRange;
  text: string;
};

export type LspDidChangeParams = {
  contentChanges: LspContentChangeEvent[];
  textDocument: LspVersionedTextDocumentIdentifier;
};

export type LspDidSaveParams = {
  text?: string;
  textDocument: LspTextDocumentIdentifier;
};

export type LspDidCloseParams = {
  textDocument: LspTextDocumentIdentifier;
};

export type LspFormattingParams = {
  textDocument: LspTextDocumentIdentifier;
};
