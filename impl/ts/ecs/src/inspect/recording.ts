import {
  components,
  get,
  query,
  type Component,
  type Data,
  type Eid,
  type Store
} from '../store';
import { checkJsonValue } from '../store/json';
import { colEqual, compareCodePoints } from '../store/query-eval';
import type {
  SystemContextType,
  SystemMatches,
  SystemOutcome,
  SystemSource
} from '../store/transactions';
import { identity, type EntityIdentity } from './identity';

export type RecordingOptions = {
  maxBytes?: number;
  maxMatchedIds?: number;
  maxRecords?: number;
  previous?: boolean;
  systems?: boolean;
};

export type RecordedChange = EntityIdentity & {
  commit: number;
  component: string;
  data?: Data | null;
  kind: 'added' | 'changed' | 'removed';
  omitted: ('data' | 'previous')[];
  previous?: { data?: Data; lifetime: string } | null;
  sequence: number;
  type: 'change';
};

type Context = { at: number; attempt: number; type: SystemContextType };

export type RecordedSystem = {
  at: number;
  context: Context | null;
  matched: number | null;
  matches?: EntityIdentity[];
  name?: string;
  omitted: ('name' | 'matches')[];
  sequence: number;
  timeSource: SystemSource;
  transactional: boolean;
  type: 'system';
};

export type RecordedOutcome = {
  durationMs: number;
  execution: number;
  outcome: SystemOutcome;
  promise?: true;
  sequence: number;
  type: 'outcome';
};

export type RecordedTransaction = {
  commit: number | null;
  execution: number;
  outcome: 'committed' | 'rolled_back' | 'unknown';
  sequence: number;
  type: 'transaction';
};

export type RecordingEntry =
  RecordedChange | RecordedSystem | RecordedOutcome | RecordedTransaction;

export type RecordingPage<R extends RecordingEntry = RecordedChange> = {
  bytes: number;
  error: 'capture_failed' | null;
  errorKind?: string;
  evicted: number;
  latest: number;
  records: R[];
  status: 'active' | 'detached' | 'failed';
};

export type Recording<R extends RecordingEntry = RecordedChange> = {
  detach(): void;
  read(options?: { after?: number; limit?: number }): RecordingPage<R>;
};

type OriginalRow = { before: Data | undefined; id: Eid; name: string };
type PendingChange = Omit<OriginalRow, 'before'> & {
  lifetime?: string;
  previous?: Data;
};
const order = (a: PendingChange, b: PendingChange) =>
  a.id - b.id || compareCodePoints(a.name, b.name);
type PendingChanges = {
  bytes: number;
  context?: Context;
  notes: Map<string, PendingChange>;
  replacement: boolean;
};
const newPending = (replacement = false): PendingChanges => ({
  bytes: 0,
  notes: new Map(),
  replacement
});
// A native brand check leaves rejected Promises untouched. Cache the
// browser fallback too. Never read .then or use instanceof on Host values.
let checkPromise: ((value: unknown) => boolean) | undefined;
const isPromise = (value: unknown) => {
  checkPromise ??=
    globalThis.process?.getBuiltinModule?.('node:util')?.types.isPromise ??
    (() => false);
  return checkPromise(value);
};

const encoder = new TextEncoder();
const size = (data: Data) => {
  checkJsonValue(data);
  return encoder.encode(JSON.stringify(data)).length;
};
const valid = (n: number) => Number.isSafeInteger(n) && n >= 0;

// Do not invoke getters or proxy traps to describe a thrown value. On older
// runtimes without the native brand check, keep just the value's type.
const errorKind = (error: unknown): string => {
  if (!Error.isError?.(error)) {
    return typeof error;
  }
  const proto = Object.getPrototypeOf(error);
  return (
    [TypeError, RangeError, SyntaxError].find(kind => kind.prototype === proto)
      ?.name ?? 'Error'
  );
};

// A recorder owns no Store reference after detachment. Its retained records
// are keyed by sequence so eviction and cursor reads need no array shifts.
class Recorder {
  private unsubscribe?: () => void;
  private readonly options: Required<RecordingOptions>;
  private readonly history = new Map<
    number,
    { bytes: number; record: RecordingEntry }
  >();
  private readonly pending: PendingChanges[] = [];
  private status: RecordingPage['status'] = 'active';
  private errorKind?: string;
  private latest = 0;
  private evicted = 0;
  private bytes = 0;
  private commits = 0;
  private attempts = 0;
  // Execution sequence -> transaction depth. Never retain callbacks, match
  // lists or a growing log of all the Systems in a long transaction.
  private readonly unresolved = new Map<number, number>();

  constructor(store: Store, options: Required<RecordingOptions>) {
    this.options = options;
    this.unsubscribe = store.transactions.observeChanges({
      context: (type, at) => {
        if (options.systems) {
          this.pending.at(-1)!.context = { at, attempt: ++this.attempts, type };
        }
      },
      deletion: id => this.stage(store, deletions(store, id)),
      detach: () => this.stop('detached'),
      fail: error => this.fail(error),
      finish: count => this.finish(store, count),
      open: replacement => {
        this.pending.push({
          ...newPending(replacement),
          context: this.pending.at(-1)?.context
        });
      },
      removal: (id, name) => {
        if (this.replacing) {
          return;
        }
        const before = get(store, id, name);
        return this.stage(store, before ? [{ before, id, name }] : []);
      },
      rollback: (count = this.pending.length) => {
        if (count) {
          this.pending.splice(-count);
          this.resolve(this.pending.length, 'rolled_back');
        }
      },
      system: (system, timeSource, at, rows) => {
        if (!options.systems || this.replacing) {
          return;
        }
        // A Frame normally reads the name for timing after the callback.
        // Never run a Host accessor early just to describe the execution.
        const name: unknown =
          typeof system === 'string'
            ? system
            : Object.getOwnPropertyDescriptor(system, 'name')?.value;
        const execution = this.start(store, name, timeSource, at, rows);
        return (durationMs, outcome, result) => {
          const promise = outcome === 'returned' && isPromise(result);
          this.append({
            durationMs,
            execution,
            outcome,
            sequence: this.latest + 1,
            type: 'outcome',
            ...(promise ? { promise: true } : {})
          });
        };
      },
      unconfirmed: active => {
        this.resolve(0, 'unknown');
        if (!active) {
          this.pending.length = 0;
          this.unresolved.clear();
        }
      },
      write: (component, rows) => {
        if (this.replacing) {
          return;
        }
        const originals = prepareWrites(store, component, rows);
        return () => this.accept(store, [this.prepare(store, originals())]);
      }
    });
  }

  private stage(store: Store, originals: Iterable<OriginalRow>) {
    if (this.replacing) {
      return;
    }
    const batch = this.prepare(store, originals);
    return () => this.accept(store, [batch]);
  }

  private stop(status: 'detached' | 'failed') {
    if (this.unsubscribe) {
      this.unsubscribe();
      this.unsubscribe = undefined;
      this.pending.length = 0;
      this.unresolved.clear();
      this.status = status;
    }
  }

  private fail(error: unknown) {
    this.stop('failed');
    this.errorKind = errorKind(error);
  }

  handle(): Recording<RecordingEntry> {
    return {
      detach: () => this.stop('detached'),
      read: ({ after = 0, limit = 100 } = {}) => {
        if (!valid(after) || !valid(limit)) {
          throw new TypeError('Invalid Recording cursor or limit');
        }
        const records: RecordingEntry[] = [];
        for (
          let i = Math.max(this.evicted, after) + 1;
          i <= this.latest && records.length < limit;
          i++
        ) {
          records.push(structuredClone(this.history.get(i)!.record));
        }
        return {
          bytes: this.bytes,
          error: this.status === 'failed' ? 'capture_failed' : null,
          ...(this.errorKind && { errorKind: this.errorKind }),
          evicted: this.evicted,
          latest: this.latest,
          records,
          status: this.status
        };
      }
    };
  }

  private finish(store: Store, count: number) {
    if (!count || !this.pending.length) {
      return;
    }
    const closed = this.pending.splice(-count);
    if (closed[0]!.replacement) {
      this.stop('detached');
      return;
    }
    const before = this.commits;
    this.accept(store, closed);
    if (this.pending.length) {
      for (const [id, depth] of this.unresolved) {
        if (depth > this.pending.length) {
          this.unresolved.set(id, this.pending.length);
        }
      }
    } else {
      this.resolve(0, 'committed', this.commits > before ? this.commits : null);
    }
  }

  private accept(store: Store, batches: PendingChanges[]) {
    const parent = this.pending.at(-1);
    const target = parent ?? batches.shift()!;
    for (const child of batches) {
      for (const [key, note] of child.notes) {
        target.notes.set(key, note);
      }
      target.bytes += child.bytes;
    }
    if (!parent) {
      this.publish(store, target);
    }
  }

  private get replacing() {
    return this.pending[0]?.replacement;
  }

  // Only successful operations install notes. An ancestor's first touch
  // already covers all inner writes.
  private prepare(store: Store, touches: Iterable<OriginalRow>) {
    const batch = newPending();
    const available =
      this.options.maxBytes - this.pending.reduce((n, f) => n + f.bytes, 0);
    for (const { before, id, name } of touches) {
      const key = id + ':' + name;
      if (batch.notes.has(key) || this.pending.some(f => f.notes.has(key))) {
        continue;
      }
      const note: PendingChange = { id, name };
      if (before !== undefined) {
        note.lifetime = identity(store, id).lifetime;
        if (this.options.previous) {
          const bytes = size(before);
          if (batch.bytes + bytes <= available) {
            note.previous = before;
            batch.bytes += bytes;
          }
        }
      }
      batch.notes.set(key, note);
    }
    return batch;
  }

  private publish(store: Store, batch: PendingChanges) {
    const sorted = [...batch.notes.values()].sort(order);
    let commit = 0;
    for (const { id, lifetime, name, previous } of sorted) {
      const data = get(store, id, name);
      if (!data && !lifetime) {
        continue;
      }
      if (!commit) {
        commit = ++this.commits;
      }
      const record: RecordedChange = {
        commit,
        component: name,
        id,
        kind: data ? (lifetime ? 'changed' : 'added') : 'removed',
        lifetime: data ? identity(store, id).lifetime : lifetime!,
        omitted: [],
        sequence: this.latest + 1,
        type: 'change'
      };
      let bytes = data ? size(data) : 0;
      if (bytes <= this.options.maxBytes) {
        record.data = data ?? null;
      } else {
        record.omitted.push('data');
        bytes = 0;
      }
      if (this.options.previous) {
        record.previous = lifetime ? { lifetime } : null;
        if (record.previous) {
          const cost = previous ? size(previous) : 0;
          if (previous && bytes + cost <= this.options.maxBytes) {
            record.previous.data = previous;
            bytes += cost;
          } else {
            record.omitted.push('previous');
          }
        }
      }
      this.append(record, bytes);
    }
  }

  private start(
    store: Store,
    name: unknown,
    timeSource: SystemSource,
    at: number,
    rows: SystemMatches
  ) {
    const sequence = this.latest + 1;
    const record: RecordedSystem = {
      at,
      context: this.pending.at(-1)?.context ?? null,
      matched: rows?.length ?? null,
      omitted: [],
      sequence,
      timeSource,
      transactional: this.pending.length > 0,
      type: 'system'
    };
    let bytes =
      typeof name === 'string'
        ? encoder.encode(JSON.stringify(name)).length
        : 0;
    if (typeof name === 'string' && bytes <= this.options.maxBytes) {
      record.name = name;
    } else {
      record.omitted.push('name');
      bytes = 0;
    }
    if (rows && this.options.maxMatchedIds) {
      const matches: EntityIdentity[] = [];
      let cost = 2; // []
      for (const row of rows) {
        if (matches.length === this.options.maxMatchedIds) {
          break;
        }
        const match = identity(store, typeof row === 'number' ? row : row[0]);
        const next =
          cost +
          (matches.length ? 1 : 0) +
          encoder.encode(JSON.stringify(match)).length;
        if (bytes + next > this.options.maxBytes) {
          break;
        }
        matches.push(match);
        cost = next;
      }
      if (bytes + cost <= this.options.maxBytes) {
        record.matches = matches;
        bytes += cost;
      }
      if (record.matches?.length !== rows.length) {
        record.omitted.push('matches');
      }
    }
    this.append(record, bytes);
    if (record.transactional) {
      this.unresolved.set(sequence, this.pending.length);
      if (this.unresolved.size > this.options.maxRecords) {
        this.unresolved.delete(this.unresolved.keys().next().value!);
      }
    }
    return sequence;
  }

  private resolve(
    depth: number,
    outcome: RecordedTransaction['outcome'],
    commit: number | null = null
  ) {
    for (const [execution, level] of this.unresolved) {
      if (level > depth) {
        this.append({
          commit,
          execution,
          outcome,
          sequence: this.latest + 1,
          type: 'transaction'
        });
        if (outcome !== 'unknown') {
          this.unresolved.delete(execution);
        }
      }
    }
  }

  private append(record: RecordingEntry, bytes = 0) {
    while (
      this.history.size >= this.options.maxRecords ||
      this.bytes + bytes > this.options.maxBytes
    ) {
      this.bytes -= this.history.get(++this.evicted)!.bytes;
      this.history.delete(this.evicted);
    }
    this.history.set(++this.latest, { bytes, record });
    this.bytes += bytes;
  }
}

type Rows = readonly (readonly [Eid, readonly unknown[]])[];

// Only repeated IDs have intermediate values that cannot be read back.
// Never call a Host getter to reconstruct such a value.
const checkPlainInput = (value: unknown): void => {
  if (value && typeof value === 'object') {
    for (const key of Object.keys(value)) {
      const field = Object.getOwnPropertyDescriptor(value, key);
      if (!field || !('value' in field)) {
        throw new TypeError('Cannot inspect an intermediate accessor');
      }
      checkPlainInput(field.value);
    }
  }
};

// Compare stored rows, so inspection never re-evaluates Host-supplied JSON.
// A batch can change a row and restore it before the final write.
const prepareWrites = (store: Store, c: Component, rows: Rows) => {
  const originals = new Map<
    Eid,
    { before?: Data; changed: boolean; last: readonly unknown[] }
  >();
  for (const [id, values] of rows) {
    const row = originals.get(id);
    if (!row) {
      const before = get(store, id, c.name);
      originals.set(id, { before, changed: !before, last: values });
    } else if (!row.changed) {
      row.changed = c.columns.some((col, i) => {
        checkPlainInput(row.last[i]);
        return !colEqual(col, row.before![col.name], row.last[i]);
      });
      row.last = values;
    }
  }
  return function* (): Iterable<OriginalRow> {
    for (const [id, { before, changed }] of originals) {
      if (before && !changed) {
        const after = get(store, id, c.name)!;
        if (
          c.columns.every(col =>
            colEqual(col, before[col.name], after[col.name])
          )
        ) {
          continue;
        }
      }
      yield { before, id, name: c.name };
    }
  };
};

// Before a deletion, follow just the affected Reference edges. The backend
// decides whether the operation succeeds and supplies the final values.
const deletions = function* (store: Store, id: Eid): Iterable<OriginalRow> {
  const deleted = new Set([id]);
  const affected = new Map<string, PendingChange>();
  for (const target of deleted) {
    for (const name of Object.keys(components(store, target))) {
      affected.set(target + ':' + name, { id: target, name });
    }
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
            affected.set(holder + ':' + name, { id: holder, name });
          }
        }
      }
    }
  }
  // Give the same previous values priority regardless of cascade traversal.
  for (const key of [...affected.values()].sort(order)) {
    yield { ...key, before: get(store, key.id, key.name) };
  }
};

export const attach = (
  store: Store,
  {
    maxBytes = 1_048_576,
    maxMatchedIds = 0,
    maxRecords = 1000,
    previous = false,
    systems = false
  }: RecordingOptions
) => {
  if (
    typeof systems !== 'boolean' ||
    !valid(maxMatchedIds) ||
    (!systems && maxMatchedIds > 0) ||
    !valid(maxRecords) ||
    !maxRecords ||
    !valid(maxBytes) ||
    typeof previous !== 'boolean'
  ) {
    throw new TypeError('Invalid Recording options');
  }
  return new Recorder(store, {
    maxBytes,
    maxMatchedIds,
    maxRecords,
    previous,
    systems
  }).handle();
};
