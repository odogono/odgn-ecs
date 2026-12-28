/** Shared by the core, EDL tools and Talk adapter. Outside the Host API. */
export { compareCodePoints } from '../store/query-eval';
export { parseNodes, type ComponentData, type EDLNode } from './compile';
export { checkDiagnostics } from './compose';
export type {
  EDLBlock,
  EDLComponentColumn,
  EDLComponentDef,
  EDLMetadata
} from './grammar-types';
export { cdefFromEDL } from './helpers';
export { dirname, isAbsolute, resolve } from './paths';
export { bindIds, resolvePaths, walk } from './references';
export {
  checkComponentDefaults,
  defineFromEDL,
  provenanceFor,
  uniqueKey,
  uniqueValue,
  validateEntitySchema,
  type PropertyProvenance,
  type SchemaIssue,
  type ValidateEntitySchemaOptions
} from './validate';
export { DEFINITION } from './record';
export { normaliseComponent, parseStrictJson } from '../store/catalogue';
