export {
  checkEntry,
  checkFiles,
  formatDiagnosticsJson,
  formatDiagnosticsText,
  type CheckEntryOptions,
  type CheckFilesOptions
} from './check';
export {
  COMPARE_OUTPUT_VERSION,
  PREFLIGHT_NOTE,
  compareCompositions,
  compareEntries,
  formatComparisonJson,
  formatComparisonText,
  type AnonymousSnapshot,
  type AtomChange,
  type CompareOptions,
  type CompareResult,
  type ElementChange,
  type ProvenanceChange,
  type CompareSideInput,
  type CompareValueState,
  type DefinitionChange,
  type DefinitionColumnChange,
  type DefinitionColumnSpec,
  type DefinitionSnapshot,
  type EntityChange,
  type EntityRename,
  type EntitySnapshot,
  type LineageChange,
  type OriginRef,
  type PropertyChange,
  type PropertyChangeGroup,
  type UnchangedOverride
} from './compare';
export {
  loadCatalogueFile,
  parseRootSpec,
  runCli,
  type CliIo
} from './cli-main';
export {
  CONFIG_FILENAME,
  ConfigError,
  findConfig,
  loadConfig,
  parseConfig
} from './config';
export { FORMAT_MAX_LINE_WIDTH, formatEDL, type FormatResult } from './format';
export {
  createLspServer,
  startLspServer,
  type LspServer,
  type LspServerOptions
} from './lsp/server';
export { findDuplicateMapKeys } from './map-keys';
export {
  parseTolerant,
  type ArrayElementNode,
  type ArrayValueNode,
  type BasesClause,
  type BlockDeclaration,
  type BooleanValueNode,
  type ColumnDefNode,
  type ColumnDefaultNode,
  type ColumnFlagKind,
  type ColumnFlagNode,
  type CommentNode,
  type ComponentDefDeclaration,
  type ComponentNode,
  type ErrorDeclaration,
  type ErrorValueNode,
  type IncludeDeclaration,
  type MapPairNode,
  type MapValueNode,
  type NameNode,
  type NullValueNode,
  type NumberValueNode,
  type PropertyNode,
  type ReferenceValueNode,
  type SourcePosition,
  type SourceRange,
  type StringValueNode,
  type TolerantDeclaration,
  type TolerantDocument,
  type TolerantError,
  type TolerantValue,
  type WasClause
} from './tolerant-parser';
export {
  CHECK_OUTPUT_VERSION,
  type CheckDiagnostic,
  type CheckEntryResult,
  type CheckResult,
  type CheckSeverity,
  type EdlConfig,
  type LoadedConfig
} from './types';
