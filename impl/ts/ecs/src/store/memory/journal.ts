import { StoreError } from '../error';

type Frame =
  | { kind: 'atomic' | 'transaction'; mark: number }
  | { kind: 'savepoint'; mark: number; name: string };

/**
 * A transaction or savepoint remembers only its position in the undo log.
 * Releasing an inner frame keeps its entries for the enclosing rollback.
 * Undo actions operate on the original containers and never log more work.
 */
export const createJournal = () => {
  const frames: Frame[] = [];
  const undo: (() => void)[] = [];

  const record = (action: () => void) => {
    if (frames.length > 0) {
      undo.push(action);
    }
  };

  const finish = (index: number, revert: boolean) => {
    if (revert) {
      const mark = frames[index]!.mark;
      while (undo.length > mark) {
        undo.pop()!();
      }
    }
    frames.length = index;
    if (index === 0) {
      undo.length = 0;
    }
  };

  const savepointIndex = (name: string) => {
    const index = frames.findLastIndex(
      frame => frame.kind === 'savepoint' && frame.name === name
    );
    if (index < 0) {
      throw new StoreError('memory', `No savepoint named '${name}'.`);
    }
    return index;
  };

  // Without an explicit begin, the outermost savepoint is the transaction.
  const transactionIndex = () => {
    if (frames.at(-1)?.kind === 'atomic') {
      throw new StoreError(
        'memory',
        'Cannot end a transaction during an atomic operation.'
      );
    }
    return Math.max(
      0,
      frames.findLastIndex(frame => frame.kind === 'transaction')
    );
  };

  return {
    active: () => frames.length > 0,
    atomic: (operation: () => void) => {
      const index = frames.length;
      frames.push({ kind: 'atomic', mark: undo.length });
      try {
        operation();
      } catch (error) {
        finish(index, true);
        throw error;
      }
      finish(index, false);
    },
    begin: () => frames.push({ kind: 'transaction', mark: undo.length }),
    clear: () => finish(0, false),
    commit: () => finish(transactionIndex(), false),
    record,
    release: (name: string) => finish(savepointIndex(name), false),
    rollback: () => {
      if (!frames.length) {
        throw new StoreError('memory', 'No active transaction to roll back.');
      }
      finish(transactionIndex(), true);
    },
    rollbackTo: (name: string) => finish(savepointIndex(name), true),
    savepoint: (name: string) =>
      frames.push({ kind: 'savepoint', mark: undo.length, name }),

    // Stored values are replaced, never mutated behind a retained reference.
    append: <T>(rows: T[], row: T) => {
      record(() => rows.pop());
      rows.push(row);
    },
    remove: <K, V>(map: Map<K, V>, key: K) => {
      if (!map.has(key)) {
        return false;
      }
      const previous = map.get(key)!;
      record(() => map.set(key, previous));
      return map.delete(key);
    },
    removeWhere: <T>(rows: T[], matches: (row: T) => boolean) => {
      // Compact in place, retaining only removed rows and their positions.
      let kept = 0;
      for (const row of rows) {
        if (matches(row)) {
          const index = kept;
          record(() => rows.splice(index, 0, row));
        } else {
          rows[kept++] = row;
        }
      }
      rows.length = kept;
    },
    replace: <T extends object, K extends keyof T>(
      target: T,
      key: K,
      value: T[K]
    ) => {
      const previous = target[key];
      record(() => {
        target[key] = previous;
      });
      target[key] = value;
    },
    set: <K, V>(map: Map<K, V>, key: K, value: V) => {
      if (map.has(key)) {
        const previous = map.get(key)!;
        record(() => map.set(key, previous));
      } else {
        record(() => map.delete(key));
      }
      map.set(key, value);
    }
  };
};
