import type { Store } from '../store';
import type { Components } from '../types';
import type { World } from '../world';
import { prepareEDL, type EDLComposition } from './compose';
import { EDLError, EDLErrorCodes } from './errors';
import type { ReadOptions } from './includes';
import { migrate } from './migrate';
import { edlRecord } from './record';

export type ExecuteOptions = ReadOptions;

// Scoped to this opening. A saved EDL hash can belong to a later Migration.
const builds = new WeakMap<Store, { anonymous: boolean; hash: string }>();
export const buildEvidence = (store: Store) => builds.get(store);

/**
 * Builds a world from EDL: the Migration of an empty world (Hero World ADR 0007). It
 * throws on any unresolved reference, and on a world already built or
 * migrated from an EDL, which `migrateEDL` brings up to date instead.
 */
export const executeEDL = <T extends Components>(
  world: World<T>,
  edl: string | EDLComposition,
  options: ExecuteOptions = {}
): void => {
  const composition = prepareEDL(edl, options);
  if (edlRecord(world).isBuilt()) {
    throw new EDLError(
      'This world has already been built from an EDL; use migrateEDL to bring it up to date',
      undefined,
      EDLErrorCodes.EDL_ALREADY_BUILT
    );
  }
  migrate(world, composition, { ...options, build: true });
  // An outer transaction can still roll back this Build.
  if (!world.store.backend.inTransaction()) {
    builds.set(world.store, {
      anonymous: composition.entities.some(e => !e.name),
      hash: composition.hash
    });
  }
};

/** Whether a world has been built from an EDL, so it resumes rather than builds */
export const isEDLBuilt = <T extends Components>(world: World<T>): boolean =>
  edlRecord(world).isBuilt();
