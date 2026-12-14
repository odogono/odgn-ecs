// The types the EDL grammar's actions return (edl.peggy). They live here,
// not in the grammar, so the generated parser's declarations can name them.

export type EDLDefinition = {
  components: Record<string, Record<string, unknown>>;
  extends?: string[];
  id: string | undefined;
  type: 'atom' | 'entity';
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
  tableName?: string;
  type: 'component';
};
