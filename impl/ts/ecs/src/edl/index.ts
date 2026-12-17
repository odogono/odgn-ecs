export {
  composeEDL,
  type EDLComposition,
  type EDLContribution,
  type ComposedEntity
} from './compose';
export type { EDLDiagnostic } from './errors';
export type { EDLLocation } from './grammar-types';
export { parse as parseEDL } from './parser';
export { EDLReference, isReference } from './grammar-types';
export { executeEDL, isEDLBuilt, type ExecuteOptions } from './execute';
export { hashEDL } from './compile';
export { readEDL, type ReadEDL, type ReadOptions } from './includes';
export {
  isEDLChanged,
  migrateEDL,
  type EntityMigration,
  type MigrateOptions,
  type MigrationPlan
} from './migrate';
export {
  serializeComponentDef,
  serializeComponentDefs,
  serializeEDL,
  serializeEntities,
  serializeEntity
} from './serialize';
export {
  EDLError,
  EDLExecutionError,
  EDLParseError,
  EDLMissingComponentError,
  EDLMissingPropertyError,
  EDLErrorCodes,
  EDLIncludeError,
  EDLUnknownEntityReferenceError,
  EDLCircularReferenceError
} from './errors';
