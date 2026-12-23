/**
 * The Store backend contract and memory backend.
 *
 * @experimental The contract may change in any release until the memory and
 * SQLite backends have both used it. Backends outside `@odgn/ecs` aren't
 * supported yet (ADR 0004, ADR 0005).
 */
export type {
  ChangeNote,
  HostGetResult,
  HostKey,
  HostKeyType,
  HostScanOptions,
  NewStoredTimer,
  PruneReceiptsOptions,
  ScriptOwner,
  StatePresence,
  StoreBackend,
  StoreCondition,
  StoreEdlBackend,
  StoreEngineBackend,
  StoreHostBackend,
  StoreOrder,
  StoreQuery,
  StoredReceipt,
  StoredTimer,
  StoredWaiting,
  TimerFilter
} from './backend';
export { entityAllocation } from './entity-ids';
export { normaliseQuery } from './index';
export { isSafeJson } from './json';
export { memoryBackend } from './memory';
export { matchesCondition, scalarKind } from './query-eval';
export {
  registerSqliteOpener,
  type SqliteBackendOpener,
  type SqliteOpenOptions
} from './registry';
export { parseStoredWorldTime } from './time';
