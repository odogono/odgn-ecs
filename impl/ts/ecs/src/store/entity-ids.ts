import type { Eid, StoreBackend } from './backend';
import { StoreError } from './error';

/** One allocator per open backend, shared by all Stores over it and outside rollback. */
export const entityAllocation = (
  largestLiveId: Eid,
  insert: (eid: Eid) => void
): Pick<
  StoreBackend,
  'advanceEntityIdFloor' | 'createEntity' | 'insertEntity'
> => {
  let last = largestLiveId;
  const insertEntity = (eid: Eid) => {
    insert(eid);
    last = Math.max(last, eid);
  };
  return {
    advanceEntityIdFloor: (minId: Eid) => {
      if (minId > last) {
        last = minId;
      }
    },
    createEntity: () => {
      if (last >= Number.MAX_SAFE_INTEGER) {
        throw new StoreError('invalid_value', 'Entity ID range exhausted.');
      }
      const eid = last + 1;
      insertEntity(eid);
      return eid;
    },
    insertEntity
  };
};
