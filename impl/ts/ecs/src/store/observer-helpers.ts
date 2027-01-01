import type { Eid } from './backend';
import { query, type Store } from './index';

/**
 * Describe a thrown value without invoking Host getters or proxy traps.
 * On older runtimes without `Error.isError`, keep just the value's `typeof`.
 */
export const safeErrorKind = (error: unknown): string => {
  if (!Error.isError?.(error)) {
    return typeof error;
  }
  const proto = Object.getPrototypeOf(error);
  return (
    [TypeError, RangeError, SyntaxError].find(kind => kind.prototype === proto)
      ?.name ?? 'Error'
  );
};

export type DeletionClosure = {
  deleted: Eid[];
  nullified: [Eid, string][];
};

/**
 * Follow cascade and nullify Reference edges from `id` before the backend
 * executes a delete. Includes cascade-deleted Entities even if they carry
 * no Components.
 */
export const collectDeletionClosure = (
  store: Store,
  id: Eid
): DeletionClosure => {
  const deleted = new Set<Eid>([id]);
  const nullified: [Eid, string][] = [];
  for (const target of deleted) {
    for (const { columns, name } of store.components.values()) {
      for (const col of columns) {
        if (col.type !== 'eid' || col.onDelete === 'restrict') {
          continue;
        }
        for (const holder of query(store, {
          where: [[name, col.name, target]]
        })) {
          if (col.onDelete === 'cascade') {
            deleted.add(holder);
          } else {
            nullified.push([holder, name]);
          }
        }
      }
    }
  }
  return { deleted: [...deleted], nullified };
};
