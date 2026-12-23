// The types the EDL grammar's actions return (edl.peggy). They live here,
// not in the grammar, so the generated parser's declarations can name them.

export type EDLDefinition = {
  components: Record<string, Record<string, unknown>>;
  extends?: string[];
  id: string | undefined;
  type: 'atom' | 'entity' | 'override';
  /** The Definition name the entity had before a rename */
  was?: string;
};

// Component definition types
export type EDLComponentColumn = {
  /** As written, or the parsed value of a `json` column's default */
  default?: unknown;
  foreignKey?: string;
  isIndexed?: boolean;
  isUnique?: boolean;
  name: string;
  optional?: boolean;
  /** The type as written; the store checks it when the definition is used */
  type: string;
  values?: string[];
};

export type EDLComponentDef = {
  columns: EDLComponentColumn[];
  id: string;
  location?: EDLLocation;
  tableName?: string;
  type: 'component';
};

const REFERENCE = Symbol('EDLReference');

/**
 * A Reference as written: the bare `$name`, or `$name.component.property`
 * with integer steps into lists. A quoted string is never one, even when it
 * starts with `$`: `"$name"` is the text `$name`.
 */
export class EDLReference {
  readonly [REFERENCE] = true;

  constructor(
    /** As written, with its `$` */
    readonly path: string,
    readonly location?: EDLLocation
  ) {}

  /** As JSON, the text it was written as, as parse output held before */
  toJSON() {
    return this.path;
  }

  toString() {
    return this.path;
  }
}

/** Whether `value` is a Reference the grammar read, not a quoted string */
export const isReference = (value: unknown): value is EDLReference =>
  typeof value === 'object' &&
  value !== null &&
  (value as Partial<Record<typeof REFERENCE, boolean>>)[REFERENCE] === true;

export type EDLLocation = { column: number; line: number; source: string };
export type EDLBlock = {
  location: EDLLocation;
  name: string;
  properties: { location: EDLLocation; name: string; value: unknown }[];
};
export type EDLMetadata = {
  bases: EDLLocation[];
  blocks: EDLBlock[];
  location: EDLLocation;
};
