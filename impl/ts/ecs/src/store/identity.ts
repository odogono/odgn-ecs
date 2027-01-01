import type { Eid } from './backend';
import type { Store } from './index';

export type EntityIdentity = { id: Eid; lifetime: string };

// An open Store can start with existing Entities, all at generation zero.
// Scope tokens to the opening, even when the World ID survives a Restore.
const openings = new WeakMap<Store, string>();
export const identity = (
  store: Store,
  id: Eid,
  generation = store.transactions.generation(id)
): EntityIdentity => {
  let opening = openings.get(store);
  if (opening === undefined) {
    opening = crypto.randomUUID();
    openings.set(store, opening);
  }
  return { id, lifetime: `${opening}:${id}:${generation}` };
};
