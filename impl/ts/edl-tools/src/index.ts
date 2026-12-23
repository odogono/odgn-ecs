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
  type CompareResult,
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
export { runCli, type CliIo } from './cli-main';
export {
  CONFIG_FILENAME,
  ConfigError,
  findConfig,
  loadConfig,
  parseConfig
} from './config';
export { findDuplicateMapKeys } from './map-keys';
export {
  CHECK_OUTPUT_VERSION,
  type CheckDiagnostic,
  type CheckEntryResult,
  type CheckResult,
  type CheckSeverity,
  type EdlConfig,
  type LoadedConfig
} from './types';
