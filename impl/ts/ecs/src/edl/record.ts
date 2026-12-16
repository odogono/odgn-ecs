import {
  component,
  define,
  put,
  query,
  remove,
  select,
  type Data,
  type Store
} from '../store';
import type { ScriptOwner } from '../store/backend';
import type { Components } from '../types';
import type { World } from '../world';

/** The component that holds an entity's Definition name, as `OdgnEdl` has it */
export const DEFINITION = component('edl_definition', [
  { name: 'name', optional: false, type: 'string', unique: true }
]);

export type { ScriptOwner };

/**
 * What a Build or Migration recorded about a world's EDL: Lineage, Script
 * owners, Definition names, the EDL values of components and the EDL's
 * hash. Delegates directly to the Store backend so reads always reflect the
 * active transaction and rollbacks never leave stale caches behind.
 */
export class EDLRecord {
  constructor(private readonly store: Store) {}

  /** Ensures the `edl_definition` component and EDL backend storage exist */
  ensure() {
    if (!this.store.components.has(DEFINITION.name)) {
      define(this.store, DEFINITION);
    }
    this.store.backend.edl.ensure();
  }

  /** Whether a Build or Migration has recorded anything */
  isBuilt() {
    return (
      this.getEDLHash() !== undefined || this.getDefinitionNames().size > 0
    );
  }

  // Atoms

  /** The ordered base atoms an atom extends, or undefined if no such atom */
  getAtomLineage(name: string): string[] | undefined {
    const lineage = this.store.backend.edl.atomLineage(name);
    return lineage ? [...lineage] : undefined;
  }

  atomNames(): string[] {
    return this.store.backend.edl.atomNames();
  }

  /** Replaces every atom's Lineage and Script ownership in declaration order */
  replaceAtoms(
    atoms: readonly { bases: readonly string[]; name: string; src?: string }[]
  ) {
    this.ensure();
    this.store.backend.edl.replaceAtoms(atoms);
  }

  // Entities

  /** The ordered base atoms a live entity was built from (empty if none or deleted) */
  getEntityLineage(eid: number): string[] {
    return this.store.backend.edl.entityLineage(eid);
  }

  setEntityLineage(eid: number, bases: readonly string[]) {
    this.ensure();
    this.store.backend.edl.setEntityLineage(eid, bases);
  }

  /** Updates entity Script ownership in declaration order, preserving surviving unmentioned owners */
  syncEntityScripts(entries: readonly { eid: number; src?: string }[]) {
    this.ensure();
    this.store.backend.edl.syncEntityScripts(entries);
  }

  /** Live atoms and entities that own a Script, in declaration order */
  getScriptOwners(): ScriptOwner[] {
    return this.store.backend.edl.scriptOwners();
  }

  // Definition names

  /** Live entities that currently hold a Definition name */
  getLiveDefinitionNames(): Map<string, number> {
    if (!this.store.components.has(DEFINITION.name)) {
      return new Map();
    }
    const names = new Map<string, number>();
    for (const [eid, { edl_definition }] of select(
      this.store,
      [DEFINITION.name],
      { with: [DEFINITION.name] }
    )) {
      names.set(edl_definition!.name as string, eid);
    }
    return names;
  }

  /** Definition names of entities deleted during play, with their historical IDs */
  getDeletedDefinitionNames(): Map<string, number> {
    return this.store.backend.edl.deletedNames();
  }

  /** The live entity currently holding `name`, or undefined */
  liveEntityNamed(name: string): number | undefined {
    if (!this.store.components.has(DEFINITION.name)) {
      return undefined;
    }
    return query(this.store, {
      where: [[DEFINITION.name, 'name', name]]
    })[0];
  }

  /**
   * Each Definition name the EDL gave, with the id of its entity: the
   * entities that have one, and those play has deleted, under the id they had
   */
  getDefinitionNames(): Map<string, number> {
    const names = new Map(this.getDeletedDefinitionNames());
    for (const [name, eid] of this.getLiveDefinitionNames()) {
      names.set(name, eid);
    }
    return names;
  }

  /** Gives a live entity a Definition name, taking it from any other first */
  setDefinitionName(name: string, eid: number) {
    this.ensure();
    for (const other of query(this.store, {
      where: [[DEFINITION.name, 'name', name]]
    })) {
      if (other !== eid) {
        remove(this.store, other, DEFINITION.name);
      }
    }
    this.store.backend.edl.deleteDeletedName(name);
    put(this.store, eid, DEFINITION.name, { name });
  }

  /** Moves a deleted entity's historical Definition name to `to` */
  renameDeletedDefinitionName(from: string, to: string, eid: number) {
    this.ensure();
    this.store.backend.edl.deleteDeletedName(from);
    this.store.backend.edl.putDeletedName(to, eid);
  }

  /** Forget a Definition name, once its entity is out of play */
  deleteDefinitionName(name: string) {
    if (this.store.components.has(DEFINITION.name)) {
      for (const eid of query(this.store, {
        where: [[DEFINITION.name, 'name', name]]
      })) {
        remove(this.store, eid, DEFINITION.name);
      }
    }
    this.store.backend.edl.deleteDeletedName(name);
  }

  // EDL values

  /** Each component's value, normalised, as the EDL last set it on a live entity */
  getEDLValues(eid: number): Record<string, Data> {
    return this.store.backend.edl.values(eid);
  }

  /** Replace the values the EDL last set on an entity */
  setEDLValues(eid: number, values: Readonly<Record<string, Data>>) {
    this.ensure();
    this.store.backend.edl.setValues(eid, values);
  }

  // Hash

  /** The hash of the EDL the world was last built or migrated from */
  getEDLHash(): string | undefined {
    return this.store.backend.edl.hash();
  }

  setEDLHash(hash: string) {
    this.ensure();
    this.store.backend.edl.setHash(hash);
  }
}

/** A world's EDL record, reading and writing directly through its Store */
export const edlRecord = <T extends Components>(world: World<T>): EDLRecord =>
  new EDLRecord(world.store);
