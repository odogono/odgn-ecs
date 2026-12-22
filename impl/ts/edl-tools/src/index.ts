export {
  checkEntry,
  checkFiles,
  formatDiagnosticsJson,
  formatDiagnosticsText,
  type CheckEntryOptions,
  type CheckFilesOptions
} from './check';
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
