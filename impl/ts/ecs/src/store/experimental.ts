/**
 * The Store backend contract and the SQLite backend.
 *
 * @experimental The contract may change in any release until the memory and
 * SQLite backends have both used it. Backends outside `@odgn/ecs` aren't
 * supported yet (ADR 0004, ADR 0005).
 */
export type {
  ChangeNote,
  NewStoredTimer,
  ScriptOwner,
  StoreBackend,
  StoreCondition,
  StoreEdlBackend,
  StoreEngineBackend,
  StoreOrder,
  StoreQuery,
  StoredTimer,
  StoredWaiting,
  TimerFilter
} from './backend';
export { memoryBackend } from './memory';
export { isSqlite, sqliteBackend, type SqliteBackend } from './sqlite';
