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
import { colEqual } from '../store/query-eval';
import { identity, type EntityIdentity } from './identity';

export type RecordingOptions = {
  maxBytes?: number;
  maxRecords?: number;
  previous?: boolean;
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

export type RecordingPage = {
  bytes: number;
  error: 'capture_failed' | null;
  evicted: number;
  latest: number;
  records: RecordedChange[];
  status: 'active' | 'detached' | 'failed';
};

export type Recording = {
  detach(): void;
  read(options?: { after?: number; limit?: number }): RecordingPage;
};

type Touch = { before: Data | undefined; id: Eid; name: string };
type Note = Omit<Touch, 'before'> & { lifetime?: string; previous?: Data };
const order = (a: Note, b: Note) =>
  a.id - b.id || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
type Frame = { bytes: number; notes: Map<string, Note>; replacement: boolean };
const frame = (replacement = false): Frame => ({
  bytes: 0,
  notes: new Map(),
  replacement
});
const encoder = new TextEncoder();
const size = (data: Data) => {
  checkJsonValue(data);
  return encoder.encode(JSON.stringify(data)).length;
};
const valid = (n: number) => Number.isSafeInteger(n) && n >= 0;

// A recorder owns no Store reference after detachment. Its retained records
// are keyed by sequence so eviction and cursor reads need no array shifts.
class Session {
  private owner?: RecordingGroup;
  private readonly options: Required<RecordingOptions>;
  private readonly history = new Map<
    number,
    { bytes: number; record: RecordedChange }
  >();
  private readonly frames: Frame[] = [];
  private status: RecordingPage['status'] = 'active';
  private latest = 0;
  private evicted = 0;
  private bytes = 0;
  private commits = 0;

  constructor(owner: RecordingGroup, options: Required<RecordingOptions>) {
    this.owner = owner;
    this.options = options;
  }

  stop(status: 'detached' | 'failed') {
    if (this.owner) {
      this.owner.remove(this);
      this.owner = undefined;
      this.frames.length = 0;
      this.status = status;
    }
  }

  handle(): Recording {
    return {
      detach: () => this.stop('detached'),
      read: ({ after = 0, limit = 100 } = {}) => {
        if (!valid(after) || !valid(limit)) {
          throw new TypeError('Invalid Recording cursor or limit');
        }
        const records: RecordedChange[] = [];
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
          evicted: this.evicted,
          latest: this.latest,
          records,
          status: this.status
        };
      }
    };
  }

  open(replacement: boolean) {
    this.frames.push(frame(replacement));
  }

  rollback(count = this.frames.length) {
    this.frames.splice(-count);
  }

  finish(store: Store, count: number) {
    const closed = this.frames.splice(-count);
    if (closed[0]!.replacement) {
      this.stop('detached');
      return;
    }
    this.accept(store, closed);
  }

  accept(store: Store, batches: Frame[]) {
    const parent = this.frames.at(-1);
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

  get replacing() {
    return this.frames[0]?.replacement;
  }

  // Only successful operations install notes. An ancestor's first touch
  // already covers all inner writes.
  prepare(store: Store, touches: Iterable<Touch>) {
    const batch = frame();
    const available =
      this.options.maxBytes - this.frames.reduce((n, f) => n + f.bytes, 0);
    for (const { before, id, name } of touches) {
      const key = id + ':' + name;
      if (batch.notes.has(key) || this.frames.some(f => f.notes.has(key))) {
        continue;
      }
      const note: Note = { id, name };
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

  private publish(store: Store, batch: Frame) {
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
}

type Rows = readonly (readonly [Eid, unknown[]])[];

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
    { before?: Data; changed: boolean; last: unknown[] }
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
  return function* (): Iterable<Touch> {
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
const deletions = function* (store: Store, id: Eid): Iterable<Touch> {
  const deleted = new Set([id]);
  const affected = new Map<string, Note>();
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

/** @internal Fan out only to internal sessions, never Host callbacks. */
export class RecordingGroup {
  private readonly sessions = new Set<Session>();
  constructor(private readonly store: Store) {}

  add(options: Required<RecordingOptions>) {
    const session = new Session(this, options);
    this.sessions.add(session);
    return session.handle();
  }

  remove(session: Session) {
    this.sessions.delete(session);
    if (!this.sessions.size) {
      this.store.transactions.recorders = undefined;
    }
  }

  private each(run: (session: Session) => void) {
    for (const session of this.sessions) {
      try {
        run(session);
      } catch {
        session.stop('failed');
      }
    }
  }

  private prepare(capture: (s: Session) => Frame | (() => Frame)) {
    const batches = new Map<Session, Frame | (() => Frame)>();
    this.each(s => {
      if (!s.replacing) {
        batches.set(s, capture(s));
      }
    });
    return () =>
      this.each(s => {
        const batch = batches.get(s);
        if (batch) {
          s.accept(this.store, [typeof batch === 'function' ? batch() : batch]);
        }
      });
  }

  write(c: Component, rows: Rows) {
    return this.prepare(s => {
      const touches = prepareWrites(this.store, c, rows);
      return () => s.prepare(this.store, touches());
    });
  }

  deletion(id: Eid) {
    return this.prepare(s => s.prepare(this.store, deletions(this.store, id)));
  }

  removal(id: Eid, name: string) {
    return this.prepare(s => {
      const before = get(this.store, id, name);
      return s.prepare(this.store, before ? [{ before, id, name }] : []);
    });
  }

  open(replacement = false) {
    this.each(s => s.open(replacement));
  }

  // A backend can finish a commit and then lose its acknowledgement.
  // Keep notes only if the Host can still retry or roll back the transaction.
  unconfirmed() {
    this.each(s => {
      if (!this.store.backend.inTransaction()) {
        s.rollback();
      }
    });
  }

  rollback(count: number) {
    this.each(s => s.rollback(count));
  }

  finish(count: number) {
    this.each(s => s.finish(this.store, count));
  }

  detach() {
    this.each(s => s.stop('detached'));
  }
}

export const attach = (
  store: Store,
  {
    maxBytes = 1_048_576,
    maxRecords = 1000,
    previous = false
  }: RecordingOptions
) => {
  if (
    !valid(maxRecords) ||
    !maxRecords ||
    !valid(maxBytes) ||
    typeof previous !== 'boolean'
  ) {
    throw new TypeError('Invalid Recording options');
  }
  const group = (store.transactions.recorders ??= new RecordingGroup(store));
  return group.add({ maxBytes, maxRecords, previous });
};
