import type { ChangeNote, Data, Eid } from './backend';
import type { Store } from './index';

/**
 * A component that changed: `added` and `changed` carry its data now,
 * `removed` carries null.
 */
export type ChangeSetEntry = [
  eid: Eid,
  name: string,
  kind: 'added' | 'changed' | 'removed',
  data: Data | null
];

// Both inspection and take resolve the first touch against the stored value.
// An addition followed by removal leaves a note but no net change.
export const changeEntry = (
  store: Store,
  { eid, existed, name }: ChangeNote,
  get: (store: Store, eid: Eid, name: string) => Data | undefined
): ChangeSetEntry | undefined => {
  const data = store.components.has(name) ? get(store, eid, name) : undefined;
  if (data) {
    return [eid, name, existed ? 'changed' : 'added', data];
  }
  return existed ? [eid, name, 'removed', null] : undefined;
};
