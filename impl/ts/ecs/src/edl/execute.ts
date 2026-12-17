import type { Components } from '../types';
import type { World } from '../world';
import { composeEDL, type EDLComposition } from './compose';
import { EDLError, EDLErrorCodes } from './errors';
import type { ReadOptions } from './includes';
import { migrate } from './migrate';
import { edlRecord } from './record';

export type ExecuteOptions = ReadOptions;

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
  const composition = typeof edl === 'string' ? composeEDL(edl, options) : edl;
  if (edlRecord(world).isBuilt()) {
    throw new EDLError(
      'This world has already been built from an EDL; use migrateEDL to bring it up to date',
      undefined,
      EDLErrorCodes.EDL_ALREADY_BUILT
    );
  }
  migrate(world, composition, { ...options, build: true });
};

/** Whether a world has been built from an EDL, so it resumes rather than builds */
export const isEDLBuilt = <T extends Components>(world: World<T>): boolean =>
  edlRecord(world).isBuilt();
