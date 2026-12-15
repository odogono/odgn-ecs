/**
 * The contract between the Store and a storage backend.
 *
 * **Experimental.** The contract may change until the memory and SQLite
 * backends have both used it, and isn't yet supported for backends outside
 * this package (ADR 0004).
 *
 * The Store checks every operation before the backend sees it ([ADR
 * 0005](../../../../../docs/adr/0005-the-store-backend-contract-is-synchronous-and-checks-before-the-backend.md)):
 * definitions are validated and the steps between two of them worked out,
 * values are checked and their defaults applied, and queries are
 * normalised. The backend carries out References, queries, Change sets,
 * transactions and redefinitions in its own way, giving the results and
 * errors in `spec/store.md`. Every operation but opening is synchronous.
 *
 * A backend reports the portable failures as a `StoreError` with the code
 * the spec gives, and any other failure under its own name, such as
 * `sqlite`.
 */
import type { Change, Column, Component } from './component';

export type Eid = number;
export type Data = Record<string, unknown>;

export type Op = '==' | '!=' | '<' | '<=' | '>' | '>=' | 'in';

/** A condition the Store has checked: its component is defined, its property exists */
export type StoreCondition = {
  /** The property's definition */
  column: Column;
  name: string;
  op: Op;
  prop: string;
  /** For `in`, a list */
  value: unknown;
};

export type StoreOrder = { dir: 'asc' | 'desc'; name: string; prop: string };

/**
 * A query the Store has normalised. Every component in `with` and `where`
 * is defined: the Store answers a query naming an undefined one with
 * nothing, without asking the backend.
 */
export type StoreQuery = {
  eids?: readonly Eid[];
  limit?: number;
  /** Skip this many (TypeScript only) */
  offset?: number;
  orderBy: readonly StoreOrder[];
  where: readonly StoreCondition[];
  /** Components every result has, including those `where` names */
  with: readonly string[];
  /** Components no result has, those that are defined (TypeScript only) */
  without: readonly string[];
};

/**
 * One component noted in the Change set: the first time it was touched
 * since the set was last taken, and whether the entity had it before then
 */
export type ChangeNote = { eid: Eid; existed: boolean; name: string };

export type StoreBackend = {
  begin: () => void;
  close: () => void;
  commit: () => void;
  createEntity: () => Eid;
  /**
   * Makes the World hold `next`, atomically. `previous` is the definition it
   * holds now, if any, and `changes` the steps between them, empty when the
   * two are equal. It is called even then, so a backend can bring its own
   * structures up to date.
   */
  define: (
    previous: Component | undefined,
    next: Component,
    changes: readonly Change[]
  ) => void;
  /** The definition the World holds under `name`, if any */
  definition: (name: string) => Component | undefined;
  /** The definitions the World holds */
  definitions: () => Component[];
  /** Deletes the entity, applying Reference actions; throws `referenced` */
  deleteEntity: (eid: Eid) => void;
  /** Every entity, in ascending id order */
  entities: () => Eid[];
  exists: (eid: Eid) => boolean;
  /** The name a backend-specific error uses as its code, such as `sqlite` */
  readonly name: string;
  recordSystemRun: (name: string, at: number) => void;
  release: (name: string) => void;
  /** Takes a component from an entity, if it has it */
  remove: (component: Component, eid: Eid) => void;
  rollback: () => void;
  /** Rolls back to the savepoint and ends it */
  rollbackTo: (name: string) => void;
  /** Opens a savepoint, which starts a transaction if none is open */
  savepoint: (name: string) => void;
  /**
   * The entities matching `query`, in order, each with its data for those of
   * `selected` it has. With nothing selected, the data is empty.
   */
  select: (
    query: StoreQuery,
    selected: readonly Component[]
  ) => [Eid, Record<string, Data>][];
  /** The World time each System last ran, by name */
  systemRuns: () => Map<string, number>;
  /** The Change set notes since this was last called, in entity then component order */
  takeChanges: () => ChangeNote[];
  /**
   * Gives each entity in `rows` the component, replacing it whole. Each row
   * holds every property's value in column order, checked and defaulted by
   * the Store. All or nothing; throws `unknown_entity` or `constraint`.
   */
  write: (
    component: Component,
    rows: readonly (readonly [Eid, readonly unknown[]])[]
  ) => void;
};
