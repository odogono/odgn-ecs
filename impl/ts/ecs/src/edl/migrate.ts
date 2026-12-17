import { addComponents } from '../component';
import { removeComponent } from '../component/remove';
import type { Components, GenericEntity } from '../types';
import { defineComponentDefs, type World } from '../world';
import { hashEDL, scriptPath } from './compile';
import { checkDiagnostics, prepareEDL, type EDLComposition } from './compose';
import {
  edlValues,
  isPlayState,
  normalise,
  readComponents,
  sameValue
} from './edl-values';
import { EDLError, EDLErrorCodes } from './errors';
import { cdefFromEDL } from './helpers';
import { readEDL, type ReadOptions } from './includes';
import { edlRecord } from './record';
import { bindIds, liveReferences } from './references';

export type MigrateOptions = ReadOptions & {
  /**
   * Make the Migration, report it, then roll it all back, as `OdgnEdl`
   * does: the plan, and any error, are the real Migration's. `prune` is
   * called too, inside the rolled-back savepoint.
   */
  dryRun?: boolean;
  /**
   * Takes an entity gone from the EDL out of play, e.g. by moving it to
   * Limbo. Without it, such entities are only reported.
   */
  prune?: (eid: number) => void;
};

/** How one entity already in the world changes */
export type EntityMigration = {
  /** Components the entity lacks and the EDL now gives it */
  added: string[];
  /**
   * Components the EDL now sets differently, which the world still held as
   * the EDL last set them
   */
  changed: string[];
  eid: number;
  /** Its bases, when they changed */
  lineage?: { from: string[]; to: string[] };
  name: string;
  /** Static components the EDL no longer gives it */
  removed: string[];
};

/** What a migration does, or would do on a dry run */
export type MigrationPlan = {
  atoms: { added: string[]; changed: string[]; removed: string[] };
  /** Definition names new in the EDL, whose entities are created */
  created: string[];
  /** Entities whose Definition name is gone from the EDL */
  gone: { eid: number; name: string }[];
  /**
   * Components the EDL sets differently from the world, left as they are
   * because they changed since the EDL last set them, or, for Play state,
   * because the world doesn't know what the EDL last set (it was built
   * before that was saved)
   */
  kept: { components: string[]; eid: number; name: string }[];
  /** Entities deleted during play; the EDL doesn't bring them back */
  missing: { eid: number; name: string }[];
  /** Whether `gone` entities were taken out of play */
  pruned: boolean;
  /**
   * Entities whose Definition name the EDL changed (`entity b was a`);
   * they keep their id and state
   */
  renamed: { eid: number; from: string; to: string }[];
  updated: EntityMigration[];
};

/**
 * Whether the EDL, with the files it includes, differs from the one the
 * world was built or migrated from. Hash the input even when it cannot compose.
 */
export const isEDLChanged = <T extends Components>(
  world: World<T>,
  edl: string | EDLComposition,
  options: ReadOptions = {}
) =>
  edlRecord(world).getEDLHash() !==
  (typeof edl === 'string' ? hashEDL(readEDL(edl, options).source) : edl.hash);

const sameList = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && a.every((v, i) => v === b[i]);

/**
 * Brings a world up to date with a changed EDL (Hero World ADR 0005, 0008). New
 * entities are created; entities already in play get each component the
 * EDL now sets, unless it changed since the EDL last set it, in which case
 * it is kept and reported. Static components the EDL no longer sets are
 * removed; Play state ones stay. Entities gone from the EDL are reported,
 * and taken out of play only by `options.prune`.
 */
export const migrateEDL = <T extends Components>(
  world: World<T>,
  edl: string | EDLComposition,
  options: MigrateOptions = {}
): MigrationPlan => migrate(world, prepareEDL(edl, options), options);

type Options = MigrateOptions & { build?: boolean };

/**
 * A Migration, or with `build` a Build: the Migration of an empty world,
 * which also makes the EDL's entities that have no Definition name.
 *
 * It is all or nothing, as `OdgnEdl`'s is. It runs in one savepoint, so if
 * it fails, or is a dry run, the World is left exactly as it was: its file,
 * its definitions and its EDL record. Source validation precedes the flush of pending writes.
 * Once application begins, those writes survive a rollback.
 */
export const migrate = <T extends Components>(
  world: World<T>,
  composition: EDLComposition,
  options: Options = {}
): MigrationPlan => {
  world.flush();
  // the record's tables exist before the savepoint, as OdgnEdl's do
  edlRecord(world).ensure();
  const keep = !options.dryRun;
  return world.inSavepoint(
    'edl_migration',
    () => applyEDL(world, composition, options),
    { keep }
  );
};

const applyEDL = <T extends Components>(
  world: World<T>,
  composition: EDLComposition,
  options: Options
): MigrationPlan => {
  const { build = false, prune } = options;
  const record = edlRecord(world);
  const cdefs = composition.definitions.map(cdefFromEDL);
  const named = composition.entities.filter(entity => entity.name);
  const liveNames = record.getLiveDefinitionNames();
  const deletedNames = record.getDeletedDefinitionNames();

  const plan: MigrationPlan = {
    atoms: { added: [], changed: [], removed: [] },
    created: [],
    gone: [],
    kept: [],
    missing: [],
    pruned: false,
    renamed: [],
    updated: []
  };

  // Atoms
  const edlAtoms = new Map(composition.atoms.map(a => [a.name, a]));
  for (const [name, atom] of edlAtoms) {
    const lineage = record.getAtomLineage(name);
    if (lineage === undefined) {
      plan.atoms.added.push(name);
    } else if (!sameList(lineage, atom.extends)) {
      plan.atoms.changed.push(name);
    }
  }
  for (const name of record.atomNames()) {
    if (!edlAtoms.has(name)) {
      plan.atoms.removed.push(name);
    }
  }

  // Match each EDL entity to the live entity it made, or its deleted name
  const edlNames = new Set(named.map(entity => entity.name!));
  const existing = new Map<string, number>();
  const renamedDeleted = new Set<string>();
  for (const { name, was } of named) {
    let liveEid = liveNames.get(name!);
    let deletedEid =
      liveEid === undefined ? deletedNames.get(name!) : undefined;
    if (
      liveEid === undefined &&
      deletedEid === undefined &&
      was !== undefined
    ) {
      if (edlNames.has(was)) {
        throw new EDLError(
          `'${name}' was '${was}', but the EDL still defines '${was}'`,
          { name, was },
          EDLErrorCodes.EDL_INVALID_RENAME
        );
      }
      const wasLive = liveNames.get(was);
      if (wasLive !== undefined) {
        liveEid = wasLive;
        plan.renamed.push({ eid: wasLive, from: was, to: name! });
        liveNames.delete(was);
        liveNames.set(name!, wasLive);
      } else {
        const wasDeleted = deletedNames.get(was);
        if (wasDeleted !== undefined) {
          deletedEid = wasDeleted;
          plan.renamed.push({ eid: wasDeleted, from: was, to: name! });
          renamedDeleted.add(name!);
          deletedNames.delete(was);
          deletedNames.set(name!, wasDeleted);
        }
      }
    }
    if (liveEid !== undefined) {
      existing.set(name!, liveEid);
    } else if (deletedEid !== undefined) {
      plan.missing.push({ eid: deletedEid, name: name! });
    } else {
      plan.created.push(name!);
    }
  }
  for (const [name, eid] of deletedNames) {
    if (!edlNames.has(name) && !liveNames.has(name)) {
      plan.gone.push({ eid, name });
    }
  }
  for (const [name, eid] of liveNames) {
    if (!edlNames.has(name)) {
      plan.gone.push({ eid, name });
    }
  }

  // Entities are made in EDL order, so a Build numbers them in that order.
  // Unnamed ones are made only by a Build, and missing entities get no id
  const missingNames = new Set(plan.missing.map(({ name }) => name));
  checkDiagnostics(liveReferences(composition.entities, missingNames, build));
  if (cdefs.length) {
    defineComponentDefs(world, cdefs);
  }
  const toCreate = new Set(plan.created);
  const created = new Map<number, number>();
  for (const [i, { name }] of composition.entities.entries()) {
    if (name ? toCreate.has(name) : build) {
      created.set(i, world.create().id);
    }
  }
  const ids = composition.entities.map(({ name }, i) =>
    name && existing.has(name) ? existing.get(name)! : created.get(i)
  );
  const byName = new Map(existing);
  for (const [i, eid] of created) {
    const name = composition.entities[i]!.name;
    if (name) {
      byName.set(name, eid);
    }
  }
  const components = composition.entities.map((entity, i) =>
    ids[i] === undefined ? {} : bindIds(entity.components, byName)
  );

  // Work out, and unless this is a dry run make, each entity's changes
  for (const [i, def] of composition.entities.entries()) {
    const { name } = def;
    const desired = components[i]!;
    const eid = ids[i];

    if (created.has(i)) {
      const entity = world.get(eid!)! as GenericEntity<T>;
      addComponents(entity as Parameters<typeof addComponents>[0], desired);
      record.setEntityLineage(eid!, def.extends);
      if (name) {
        record.setDefinitionName(name, eid!);
      }
      continue;
    }
    if (!name || !existing.has(name)) {
      continue;
    }

    const current = readComponents(world, eid!);
    const lastSet = record.getEDLValues(eid!);

    const change: EntityMigration = {
      added: [],
      changed: [],
      eid: eid!,
      name,
      removed: []
    };
    const kept: string[] = [];
    for (const [component, data] of Object.entries(desired)) {
      const now = current[component];
      if (!now) {
        change.added.push(component);
      } else {
        const stored = normalise(world, component, now);
        if (sameValue(normalise(world, component, data), stored)) {
          continue;
        }
        // A component is set only where the world still holds what the EDL
        // last set; without a saved value, static ones are set and Play
        // state is kept
        const saved = lastSet[component];
        const untouched =
          saved === undefined
            ? !isPlayState(world, component)
            : sameValue(saved, stored);
        (untouched ? change.changed : kept).push(component);
      }
    }
    for (const component of world.defs.keys()) {
      if (
        current[component] &&
        !(component in desired) &&
        !isPlayState(world, component)
      ) {
        change.removed.push(component);
      }
    }
    if (kept.length > 0) {
      plan.kept.push({ components: kept, eid: eid!, name });
    }
    const lineage = record.getEntityLineage(eid!);
    if (!sameList(lineage, def.extends)) {
      change.lineage = { from: lineage, to: [...def.extends] };
    }

    const isChanged =
      change.added.length + change.changed.length + change.removed.length > 0 ||
      change.lineage;
    if (!isChanged) {
      continue;
    }
    plan.updated.push(change);

    const entity = world.query({
      entity: { id: eid!, world } as GenericEntity<T>,
      maybe: [...world.defs.keys()] as (keyof T)[]
    })! as GenericEntity<T>;
    // Adding a component the entity has replaces it whole
    addComponents(
      entity as Parameters<typeof addComponents>[0],
      Object.fromEntries(
        [...change.added, ...change.changed].map(c => [c, desired[c]])
      )
    );
    for (const component of change.removed) {
      removeComponent(entity, component as keyof T);
    }
    if (change.lineage) {
      record.setEntityLineage(eid!, def.extends);
    }
  }

  // What the EDL now sets is what later migrations compare play against
  for (const [i, { name }] of composition.entities.entries()) {
    if (name && !missingNames.has(name)) {
      record.setEDLValues(ids[i]!, edlValues(world, components[i]!));
    }
  }

  for (const { eid, from, to } of plan.renamed) {
    if (renamedDeleted.has(to)) {
      record.renameDeletedDefinitionName(from, to, eid);
    } else {
      record.deleteDefinitionName(from);
      record.setDefinitionName(to, eid);
    }
  }

  // Atoms' Lineage and Script owners are rewritten from the EDL in declaration order
  record.replaceAtoms(
    [...edlAtoms].map(([name, atom]) => ({
      bases: atom.extends,
      name,
      src: scriptPath(atom)
    }))
  );
  // Entity Script owners follow EDL declaration order, keeping surviving unmentioned owners after
  const scriptEntries: { eid: number; src?: string }[] = [];
  for (const [i, def] of composition.entities.entries()) {
    const eid = ids[i];
    if (eid !== undefined) {
      scriptEntries.push({ eid, src: scriptPath(def) });
    }
  }
  record.syncEntityScripts(scriptEntries);

  if (prune) {
    for (const { eid, name } of plan.gone) {
      // Recheck live ownership before each callback (e.g. deleted in play or
      // cascade-deleted by an earlier prune callback)
      if (record.liveEntityNamed(name) === eid) {
        prune(eid);
      }
      record.deleteDefinitionName(name);
    }
    plan.pruned = plan.gone.length > 0;
  }

  record.setEDLHash(composition.hash);
  world.flush();
  return plan;
};
