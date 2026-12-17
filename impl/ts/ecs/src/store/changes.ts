import type { ChangeNote } from './backend';
import { get, type ChangeSetEntry, type Store } from './index';

// Both inspection and take resolve the first touch against the stored value.
// An addition followed by removal leaves a note but no net change.
export const changeEntry = (
  store: Store,
  { eid, existed, name }: ChangeNote
): ChangeSetEntry | undefined => {
  const data = store.components.has(name) ? get(store, eid, name) : undefined;
  if (data) {
    return [eid, name, existed ? 'changed' : 'added', data];
  }
  return existed ? [eid, name, 'removed', null] : undefined;
};
