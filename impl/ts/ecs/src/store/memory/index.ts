/**
 * Pure in-memory StoreBackend implementation (ADR 0004, ADR 0005).
 *
 * Holds a fresh, private World in JS Maps/Sets with no SQLite dependency.
 * Transactions and nested savepoints use full-state snapshots so failed
 * operations, Segments and Steps roll back atomically while monotonic timer
 * and waiting-input IDs keep advancing across the open backend.
 */
import type {
  ChangeNote,
  Data,
  Eid,
  HostGetResult,
  HostKey,
  HostKeyType,
  HostScanOptions,
  NewStoredTimer,
  PruneReceiptsOptions,
  ScriptOwner,
  StoreBackend,
  StoreCondition,
  StoreEdlBackend,
  StoreEngineBackend,
  StoreHostBackend,
  StoreOrder,
  StoreQuery,
  StoredReceipt,
  StoredTimer,
  StoredWaiting,
  TimerFilter
} from '../backend';
import {
  defaultValue,
  type Change,
  type Column,
  type Component
} from '../component';
import { StoreError } from '../error';
import { generateWorldId, normaliseWorldId } from '../format';

type EdlAtomRecord = {
  bases: string[];
  name: string;
  src?: string;
};

type EdlState = {
  atomMap: Map<string, string[]>;
  atoms: EdlAtomRecord[];
  deletedNames: Map<string, Eid>;
  entityLineage: Map<Eid, string[]>;
  entityScripts: { eid: Eid; src: string }[];
  hash: string | undefined;
  values: Map<Eid, Record<string, Data>>;
};

type WaitingRow = {
  actor: Eid | null;
  id: number;
  input: string;
};

type EngineState = {
  receipts: Map<string, StoredReceipt>;
  timers: StoredTimer[];
  waiting: WaitingRow[];
  worldTime: number;
};

type HostState = {
  collections: Map<string, HostKeyType>;
  items: Map<string, Map<HostKey, unknown>>;
};

type MemoryState = {
  changeNotes: Map<string, ChangeNote>;
  definitions: Map<string, Component>;
  edl: EdlState;
  engine: EngineState;
  entities: Set<Eid>;
  frameTime: number;
  host: HostState;
  systemRuns: Map<string, number>;
  tables: Map<string, Map<Eid, Data>>;
  worldId: string;
};

type TxFrame = {
  kind: 'savepoint' | 'tx';
  name?: string;
  snapshot: MemoryState;
};

const asciiLower = (s: string): string =>
  s.replaceAll(/[A-Z]/g, ch => String.fromCharCode(ch.charCodeAt(0) + 32));

const clone = <T>(value: T): T =>
  value === null || value === undefined || typeof value !== 'object'
    ? value
    : structuredClone(value);

const cloneState = (s: MemoryState): MemoryState => {
  const tables = new Map<string, Map<Eid, Data>>();
  for (const [name, rows] of s.tables) {
    const copy = new Map<Eid, Data>();
    for (const [eid, data] of rows) {
      copy.set(eid, clone(data));
    }
    tables.set(name, copy);
  }
  const changeNotes = new Map<string, ChangeNote>();
  for (const [k, note] of s.changeNotes) {
    changeNotes.set(k, { ...note });
  }
  const definitions = new Map<string, Component>();
  for (const [name, comp] of s.definitions) {
    definitions.set(name, clone(comp));
  }
  const atomMap = new Map<string, string[]>();
  for (const [name, bases] of s.edl.atomMap) {
    atomMap.set(name, [...bases]);
  }
  const entityLineage = new Map<Eid, string[]>();
  for (const [eid, bases] of s.edl.entityLineage) {
    entityLineage.set(eid, [...bases]);
  }
  const values = new Map<Eid, Record<string, Data>>();
  for (const [eid, record] of s.edl.values) {
    values.set(eid, clone(record));
  }
  const hostItems = new Map<string, Map<HostKey, unknown>>();
  for (const [col, entries] of s.host.items) {
    const copy = new Map<HostKey, unknown>();
    for (const [k, v] of entries) {
      copy.set(k, clone(v));
    }
    hostItems.set(col, copy);
  }
  const receipts = new Map<string, StoredReceipt>();
  for (const [k, r] of s.engine.receipts) {
    receipts.set(k, {
      hasResult: r.hasResult,
      key: r.key,
      ...(r.hasResult ? { result: clone(r.result) } : {}),
      worldTime: r.worldTime
    });
  }
  return {
    changeNotes,
    definitions,
    edl: {
      atomMap,
      atoms: s.edl.atoms.map(a => ({
        bases: [...a.bases],
        name: a.name,
        ...(a.src === undefined ? {} : { src: a.src })
      })),
      deletedNames: new Map(s.edl.deletedNames),
      entityLineage,
      entityScripts: s.edl.entityScripts.map(e => ({ ...e })),
      hash: s.edl.hash,
      values
    },
    engine: {
      receipts,
      timers: s.engine.timers.map(t => ({ ...t })),
      waiting: s.engine.waiting.map(w => ({ ...w })),
      worldTime: s.engine.worldTime
    },
    entities: new Set(s.entities),
    frameTime: s.frameTime,
    host: {
      collections: new Map(s.host.collections),
      items: hostItems
    },
    systemRuns: new Map(s.systemRuns),
    tables,
    worldId: s.worldId
  };
};

const emptyState = (worldId: string): MemoryState => ({
  changeNotes: new Map(),
  definitions: new Map(),
  edl: {
    atomMap: new Map(),
    atoms: [],
    deletedNames: new Map(),
    entityLineage: new Map(),
    entityScripts: [],
    hash: undefined,
    values: new Map()
  },
  engine: {
    receipts: new Map(),
    timers: [],
    waiting: [],
    worldTime: 0
  },
  entities: new Set(),
  frameTime: 0,
  host: {
    collections: new Map(),
    items: new Map()
  },
  systemRuns: new Map(),
  tables: new Map(),
  worldId
});

const canonicalJson = (value: unknown): string => {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(',')}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>).sort(
    ([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)
  );
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
};

const colEqual = (col: Column, a: unknown, b: unknown): boolean => {
  const na = a === undefined ? null : a;
  const nb = b === undefined ? null : b;
  if (na === null || nb === null) {
    return na === nb;
  }
  if (col.type === 'json' || col.type === 'array') {
    return canonicalJson(na) === canonicalJson(nb);
  }
  if (col.caseInsensitive && typeof na === 'string' && typeof nb === 'string') {
    return asciiLower(na) === asciiLower(nb);
  }
  return na === nb;
};

const uniqueKey = (col: Column, value: unknown): string => {
  if (col.type === 'json' || col.type === 'array') {
    return `j:${canonicalJson(value)}`;
  }
  if (col.caseInsensitive && typeof value === 'string') {
    return `s:${asciiLower(value)}`;
  }
  return `${typeof value}:${String(value)}`;
};

const compareCodePoints = (a: string, b: string): number => {
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    const ca = a.codePointAt(i)!;
    const cb = b.codePointAt(j)!;
    if (ca !== cb) {
      return ca < cb ? -1 : 1;
    }
    i += ca > 0xff_ff ? 2 : 1;
    j += cb > 0xff_ff ? 2 : 1;
  }
  return i < a.length ? 1 : j < b.length ? -1 : 0;
};

const compareValues = (col: Column, a: unknown, b: unknown): number => {
  if (typeof a === 'number' && typeof b === 'number') {
    return a < b ? -1 : a > b ? 1 : 0;
  }
  if (typeof a === 'boolean' && typeof b === 'boolean') {
    return Number(a) - Number(b);
  }
  if (typeof a === 'string' && typeof b === 'string') {
    const sa = col.caseInsensitive ? asciiLower(a) : a;
    const sb = col.caseInsensitive ? asciiLower(b) : b;
    return compareCodePoints(sa, sb);
  }
  return compareCodePoints(canonicalJson(a), canonicalJson(b));
};

const matchesCondition = (cond: StoreCondition, raw: unknown): boolean => {
  const actual = raw === undefined ? null : raw;
  const target = cond.value === undefined ? null : cond.value;
  switch (cond.op) {
    case '==':
      return colEqual(cond.column, actual, target);
    case '!=':
      return !colEqual(cond.column, actual, target);
    case '<':
      return (
        actual !== null &&
        target !== null &&
        compareValues(cond.column, actual, target) < 0
      );
    case '<=':
      return (
        actual !== null &&
        target !== null &&
        compareValues(cond.column, actual, target) <= 0
      );
    case '>':
      return (
        actual !== null &&
        target !== null &&
        compareValues(cond.column, actual, target) > 0
      );
    case '>=':
      return (
        actual !== null &&
        target !== null &&
        compareValues(cond.column, actual, target) >= 0
      );
    case 'in': {
      if (actual === null) {
        return false;
      }
      const list = target as readonly unknown[];
      return list.some(
        item => item !== null && colEqual(cond.column, actual, item)
      );
    }
  }
};

const rowEquals = (component: Component, a: Data, b: Data): boolean =>
  component.columns.every(col => colEqual(col, a[col.name], b[col.name]));

const changeKey = (eid: Eid, name: string) => `${eid}\0${name}`;

const validateUnique = (
  comp: Component,
  table: Map<Eid, Data>,
  code: 'constraint' | 'incompatible_change'
) => {
  for (const col of comp.columns) {
    if (!col.unique) {
      continue;
    }
    const seen = new Set<string>();
    for (const data of table.values()) {
      const val = data[col.name];
      if (val === null || val === undefined) {
        continue;
      }
      const key = uniqueKey(col, val);
      if (seen.has(key)) {
        throw new StoreError(
          code,
          `Component '${comp.name}' column '${col.name}' has duplicate unique value.`
        );
      }
      seen.add(key);
    }
  }
};

export type MemoryBackendOptions = {
  /** Optional Host-supplied UUID for the new World */
  worldId?: string;
};

/**
 * Opens a fresh, private in-memory StoreBackend with no SQLite dependency.
 */
export const memoryBackend = (
  options: MemoryBackendOptions = {}
): StoreBackend => {
  const initialId =
    options.worldId === undefined
      ? generateWorldId()
      : normaliseWorldId(options.worldId);
  let state = emptyState(initialId);
  const stack: TxFrame[] = [];
  let nextTimerId = 1;
  let nextWaitingId = 1;
  let closed = false;

  const ensureOpen = () => {
    if (closed) {
      throw new StoreError('memory', 'The in-memory World has been closed.');
    }
  };

  const noteChange = (eid: Eid, name: string, existed: boolean) => {
    const key = changeKey(eid, name);
    if (!state.changeNotes.has(key)) {
      state.changeNotes.set(key, { eid, existed, name });
    }
  };

  const validateReferences = (
    comp: Component,
    table: Map<Eid, Data>,
    code: 'constraint' | 'dangling_reference'
  ) => {
    for (const col of comp.columns) {
      if (col.type !== 'eid') {
        continue;
      }
      for (const [eid, data] of table) {
        const target = data[col.name];
        if (
          target !== null &&
          target !== undefined &&
          !state.entities.has(target as Eid)
        ) {
          throw new StoreError(
            code,
            `Component '${comp.name}' on entity ${eid} references unknown entity ${String(target)}.`
          );
        }
      }
    }
  };

  const edl: StoreEdlBackend = {
    atomLineage: name => {
      ensureOpen();
      const bases = state.edl.atomMap.get(name);
      return bases ? [...bases] : undefined;
    },
    atomNames: () => {
      ensureOpen();
      return state.edl.atoms.map(a => a.name);
    },
    deleteDeletedName: name => {
      ensureOpen();
      state.edl.deletedNames.delete(name);
    },
    deletedNames: () => {
      ensureOpen();
      return new Map(state.edl.deletedNames);
    },
    ensure: () => {
      ensureOpen();
    },
    entityLineage: eid => {
      ensureOpen();
      if (!state.entities.has(eid)) {
        return [];
      }
      return [...(state.edl.entityLineage.get(eid) ?? [])];
    },
    hash: () => {
      ensureOpen();
      return state.edl.hash;
    },
    putDeletedName: (name, eid) => {
      ensureOpen();
      state.edl.deletedNames.set(name, eid);
    },
    replaceAtoms: atoms => {
      ensureOpen();
      state.edl.atoms = atoms.map(a => ({
        bases: [...a.bases],
        name: a.name,
        ...(a.src === undefined ? {} : { src: a.src })
      }));
      state.edl.atomMap = new Map(
        state.edl.atoms.map(a => [a.name, [...a.bases]])
      );
    },
    scriptOwners: () => {
      ensureOpen();
      const out: ScriptOwner[] = [];
      for (const atom of state.edl.atoms) {
        if (atom.src !== undefined) {
          out.push({ kind: 'atom', name: atom.name, src: atom.src });
        }
      }
      for (const entry of state.edl.entityScripts) {
        if (state.entities.has(entry.eid)) {
          out.push({ eid: entry.eid, kind: 'entity', src: entry.src });
        }
      }
      return out;
    },
    setEntityLineage: (eid, bases) => {
      ensureOpen();
      if (state.entities.has(eid)) {
        state.edl.entityLineage.set(eid, [...bases]);
      }
    },
    setHash: hash => {
      ensureOpen();
      state.edl.hash = hash;
    },
    setValues: (eid, values) => {
      ensureOpen();
      if (state.entities.has(eid)) {
        state.edl.values.set(eid, clone(values));
      }
    },
    syncEntityScripts: entries => {
      ensureOpen();
      const mentioned = new Set(entries.map(e => e.eid));
      const next: { eid: Eid; src: string }[] = [];
      for (const entry of entries) {
        if (entry.src !== undefined && state.entities.has(entry.eid)) {
          next.push({ eid: entry.eid, src: entry.src });
        }
      }
      for (const existing of state.edl.entityScripts) {
        if (!mentioned.has(existing.eid) && state.entities.has(existing.eid)) {
          next.push(existing);
        }
      }
      state.edl.entityScripts = next;
    },
    values: eid => {
      ensureOpen();
      if (!state.entities.has(eid)) {
        return {};
      }
      return clone(state.edl.values.get(eid) ?? {});
    }
  };

  const engine: StoreEngineBackend = {
    cancelTimer: (owner, script, name) => {
      ensureOpen();
      state.engine.timers = state.engine.timers.filter(
        t => !(t.owner === owner && t.script === script && t.name === name)
      );
    },
    deleteWaiting: id => {
      ensureOpen();
      state.engine.waiting = state.engine.waiting.filter(w => w.id !== id);
    },
    ensure: () => {
      ensureOpen();
    },
    getReceipt: key => {
      ensureOpen();
      const r = state.engine.receipts.get(key);
      if (!r) {
        return undefined;
      }
      return {
        hasResult: r.hasResult,
        key: r.key,
        ...(r.hasResult ? { result: clone(r.result) } : {}),
        worldTime: r.worldTime
      };
    },
    insertWaiting: (actor, input) => {
      ensureOpen();
      const id = nextWaitingId++;
      state.engine.waiting.push({ actor, id, input });
      return id;
    },
    listReceipts: () => {
      ensureOpen();
      return [...state.engine.receipts.values()]
        .sort((a, b) => compareCodePoints(a.key, b.key))
        .map(r => ({
          hasResult: r.hasResult,
          key: r.key,
          ...(r.hasResult ? { result: clone(r.result) } : {}),
          worldTime: r.worldTime
        }));
    },
    listTimers: (filter: TimerFilter = {}) => {
      ensureOpen();
      const filtered = state.engine.timers.filter(t => {
        if (filter.id !== undefined && t.id !== filter.id) {
          return false;
        }
        if (filter.owner !== undefined && t.owner !== filter.owner) {
          return false;
        }
        if (filter.script !== undefined && t.script !== filter.script) {
          return false;
        }
        if (filter.dueAt !== undefined && t.at > filter.dueAt) {
          return false;
        }
        return true;
      });
      if (filter.dueAt !== undefined) {
        filtered.sort((a, b) => (a.at !== b.at ? a.at - b.at : a.id - b.id));
      } else {
        filtered.sort((a, b) => a.id - b.id);
      }
      return filtered.map(t => ({ ...t }));
    },
    listWaiting: (): StoredWaiting[] => {
      ensureOpen();
      return state.engine.waiting.map(({ actor, input }) => ({
        actor,
        input
      }));
    },
    nextTimerAt: () => {
      ensureOpen();
      let min: number | undefined;
      for (const t of state.engine.timers) {
        if (min === undefined || t.at < min) {
          min = t.at;
        }
      }
      return min;
    },
    pruneReceipts: (options: PruneReceiptsOptions = {}) => {
      ensureOpen();
      const keySet =
        options.keys === undefined ? undefined : new Set(options.keys);
      let pruned = 0;
      for (const [k, r] of state.engine.receipts) {
        if (keySet !== undefined && !keySet.has(k)) {
          continue;
        }
        if (
          options.beforeWorldTime !== undefined &&
          !(r.worldTime < options.beforeWorldTime)
        ) {
          continue;
        }
        state.engine.receipts.delete(k);
        pruned += 1;
      }
      return pruned;
    },
    putReceipt: receipt => {
      ensureOpen();
      const stored: StoredReceipt = {
        hasResult: receipt.hasResult,
        key: receipt.key,
        worldTime: receipt.worldTime
      };
      if (receipt.hasResult) {
        const encoded = JSON.stringify(receipt.result);
        stored.result = JSON.parse(encoded);
      }
      state.engine.receipts.set(receipt.key, stored);
    },
    removeTimer: id => {
      ensureOpen();
      state.engine.timers = state.engine.timers.filter(t => t.id !== id);
    },
    restoreTimer: timer => {
      ensureOpen();
      if (!state.entities.has(timer.owner)) {
        throw new StoreError(
          'constraint',
          `Timer owner entity ${timer.owner} does not exist.`
        );
      }
      state.engine.timers = state.engine.timers.filter(
        t =>
          t.id !== timer.id &&
          !(
            t.owner === timer.owner &&
            t.script === timer.script &&
            t.name === timer.name
          )
      );
      state.engine.timers.push({ ...timer });
      if (timer.id >= nextTimerId) {
        nextTimerId = timer.id + 1;
      }
    },
    scheduleTimer: (timer: NewStoredTimer) => {
      ensureOpen();
      if (!state.entities.has(timer.owner)) {
        throw new StoreError(
          'constraint',
          `Timer owner entity ${timer.owner} does not exist.`
        );
      }
      const id = nextTimerId++;
      state.engine.timers = state.engine.timers.filter(
        t =>
          !(
            t.owner === timer.owner &&
            t.script === timer.script &&
            t.name === timer.name
          )
      );
      state.engine.timers.push({ ...timer, id });
      return id;
    },
    setWorldTime: ms => {
      ensureOpen();
      state.engine.worldTime = ms;
    },
    takeWaiting: (): StoredWaiting[] => {
      ensureOpen();
      const out = state.engine.waiting.map(({ actor, input }) => ({
        actor,
        input
      }));
      state.engine.waiting = [];
      return out;
    },
    worldTime: () => {
      ensureOpen();
      return state.engine.worldTime;
    }
  };

  const host: StoreHostBackend = {
    collections: () => {
      ensureOpen();
      return new Map(state.host.collections);
    },
    count: collection => {
      ensureOpen();
      return state.host.items.get(collection)?.size ?? 0;
    },
    define: (collection, keyType) => {
      ensureOpen();
      state.host.collections.set(collection, keyType);
      if (!state.host.items.has(collection)) {
        state.host.items.set(collection, new Map());
      }
    },
    delete: (collection, _keyType, key) => {
      ensureOpen();
      state.host.items.get(collection)?.delete(key);
    },
    get: (collection, _keyType, key): HostGetResult => {
      ensureOpen();
      const map = state.host.items.get(collection);
      if (!map || !map.has(key)) {
        return { found: false };
      }
      return { found: true, value: clone(map.get(key)) };
    },
    put: (collection, _keyType, key, value) => {
      ensureOpen();
      let map = state.host.items.get(collection);
      if (!map) {
        map = new Map();
        state.host.items.set(collection, map);
      }
      // Round-trip through JSON so memory matches SQLite (e.g. -0 becomes 0)
      const encoded = JSON.stringify(value);
      map.set(key, JSON.parse(encoded));
    },
    scan: (collection, keyType, options: HostScanOptions = {}) => {
      ensureOpen();
      const map = state.host.items.get(collection);
      if (!map || map.size === 0) {
        return [];
      }
      const cmp = (a: HostKey, b: HostKey) =>
        keyType === 'int'
          ? (a as number) < (b as number)
            ? -1
            : (a as number) > (b as number)
              ? 1
              : 0
          : compareCodePoints(a as string, b as string);

      let entries = [...map.entries()];
      if (options.from !== undefined) {
        const from = options.from;
        entries = entries.filter(([k]) => cmp(k, from) >= 0);
      }
      if (options.to !== undefined) {
        const to = options.to;
        entries = entries.filter(([k]) => cmp(k, to) <= 0);
      }
      const dir = options.order === 'desc' ? -1 : 1;
      entries.sort(([a], [b]) => cmp(a, b) * dir);
      if (options.limit !== undefined) {
        entries = entries.slice(0, options.limit);
      }
      return entries.map(([k, v]) => [k, clone(v)]);
    }
  };

  return {
    begin: () => {
      ensureOpen();
      stack.push({ kind: 'tx', snapshot: cloneState(state) });
    },
    close: () => {
      closed = true;
      stack.length = 0;
      state = emptyState('');
    },
    commit: () => {
      ensureOpen();
      for (let i = stack.length - 1; i >= 0; i--) {
        if (stack[i]!.kind === 'tx') {
          stack.length = i;
          return;
        }
      }
      stack.length = 0;
    },
    createEntity: () => {
      ensureOpen();
      let max = 0;
      for (const eid of state.entities) {
        if (eid > max) {
          max = eid;
        }
      }
      const eid = max + 1;
      state.entities.add(eid);
      // Fresh entity starts with no EDL history even if ID was previously used
      state.edl.entityLineage.delete(eid);
      state.edl.values.delete(eid);
      state.edl.entityScripts = state.edl.entityScripts.filter(
        e => e.eid !== eid
      );
      return eid;
    },
    define: (
      previous: Component | undefined,
      next: Component,
      changes: readonly Change[]
    ) => {
      ensureOpen();
      const saved = cloneState(state);
      try {
        if (!previous) {
          state.definitions.set(next.name, clone(next));
          if (!state.tables.has(next.name)) {
            state.tables.set(next.name, new Map());
          }
          return;
        }
        const table = state.tables.get(next.name) ?? new Map<Eid, Data>();
        state.tables.set(next.name, table);
        for (const change of changes) {
          switch (change.kind) {
            case 'add': {
              for (const row of table.values()) {
                row[change.col.name] = clone(defaultValue(next, change.col));
              }
              break;
            }
            case 'fill': {
              for (const row of table.values()) {
                if (
                  row[change.col.name] === null ||
                  row[change.col.name] === undefined
                ) {
                  row[change.col.name] = clone(defaultValue(next, change.col));
                }
              }
              break;
            }
            case 'drop': {
              for (const row of table.values()) {
                delete row[change.name];
              }
              break;
            }
            case 'rebuild': {
              break;
            }
          }
        }
        validateUnique(next, table, 'incompatible_change');
        validateReferences(next, table, 'dangling_reference');
        state.definitions.set(next.name, clone(next));
      } catch (error) {
        state = saved;
        throw error;
      }
    },
    definition: name => {
      ensureOpen();
      const comp = state.definitions.get(name);
      return comp ? clone(comp) : undefined;
    },
    definitions: () => {
      ensureOpen();
      return [...state.definitions.values()].map(c => clone(c));
    },
    deleteEntity: eid => {
      ensureOpen();
      if (!state.entities.has(eid)) {
        return;
      }
      const saved = cloneState(state);
      try {
        // Phase 1: transitive cascade closure
        const toDelete = new Set<Eid>([eid]);
        const queue: Eid[] = [eid];
        while (queue.length > 0) {
          const target = queue.shift()!;
          for (const [compName, comp] of state.definitions) {
            const cascadeCols = comp.columns.filter(
              c => c.type === 'eid' && c.onDelete === 'cascade'
            );
            if (cascadeCols.length === 0) {
              continue;
            }
            const table = state.tables.get(compName);
            if (!table) {
              continue;
            }
            for (const [holderEid, row] of table) {
              if (toDelete.has(holderEid)) {
                continue;
              }
              if (cascadeCols.some(c => row[c.name] === target)) {
                toDelete.add(holderEid);
                queue.push(holderEid);
              }
            }
          }
        }

        // Phase 2: check restrict references from any surviving entity
        for (const [compName, comp] of state.definitions) {
          const restrictCols = comp.columns.filter(
            c => c.type === 'eid' && c.onDelete === 'restrict'
          );
          if (restrictCols.length === 0) {
            continue;
          }
          const table = state.tables.get(compName);
          if (!table) {
            continue;
          }
          for (const [holderEid, row] of table) {
            if (toDelete.has(holderEid)) {
              continue;
            }
            for (const col of restrictCols) {
              const ref = row[col.name];
              if (
                ref !== null &&
                ref !== undefined &&
                toDelete.has(ref as Eid)
              ) {
                throw new StoreError(
                  'referenced',
                  `Entity ${String(ref)} is referenced by ${compName}.${col.name} of ${holderEid}.`
                );
              }
            }
          }
        }

        // Phase 3: apply deletions and nullifications
        const edlDefTable = state.tables.get('edl_definition');
        for (const target of toDelete) {
          const edlRow = edlDefTable?.get(target);
          if (edlRow && typeof edlRow.name === 'string') {
            state.edl.deletedNames.set(edlRow.name, target);
          }
          state.entities.delete(target);
          for (const [compName, table] of state.tables) {
            if (table.delete(target)) {
              noteChange(target, compName, true);
            }
          }
          state.edl.entityLineage.delete(target);
          state.edl.values.delete(target);
        }
        state.edl.entityScripts = state.edl.entityScripts.filter(
          e => !toDelete.has(e.eid)
        );
        state.engine.timers = state.engine.timers.filter(
          t => !toDelete.has(t.owner)
        );

        for (const [compName, comp] of state.definitions) {
          const nullifyCols = comp.columns.filter(
            c => c.type === 'eid' && c.onDelete === 'nullify'
          );
          if (nullifyCols.length === 0) {
            continue;
          }
          const table = state.tables.get(compName);
          if (!table) {
            continue;
          }
          for (const [holderEid, row] of table) {
            let changed = false;
            for (const col of nullifyCols) {
              const ref = row[col.name];
              if (
                ref !== null &&
                ref !== undefined &&
                toDelete.has(ref as Eid)
              ) {
                row[col.name] = null;
                changed = true;
              }
            }
            if (changed) {
              noteChange(holderEid, compName, true);
            }
          }
        }
      } catch (error) {
        state = saved;
        throw error;
      }
    },
    edl,
    engine,
    ensureEntity: eid => {
      ensureOpen();
      if (!state.entities.has(eid)) {
        state.entities.add(eid);
        state.edl.entityLineage.delete(eid);
        state.edl.values.delete(eid);
        state.edl.entityScripts = state.edl.entityScripts.filter(
          e => e.eid !== eid
        );
      }
    },
    entities: () => {
      ensureOpen();
      return [...state.entities].sort((a, b) => a - b);
    },
    exists: eid => {
      ensureOpen();
      return state.entities.has(eid);
    },
    frameTime: () => {
      ensureOpen();
      return state.frameTime;
    },
    host,
    inTransaction: () => {
      ensureOpen();
      return stack.length > 0;
    },
    name: 'memory',
    recordSystemRun: (name, at) => {
      ensureOpen();
      state.systemRuns.set(name, at);
    },
    release: name => {
      ensureOpen();
      for (let i = stack.length - 1; i >= 0; i--) {
        if (stack[i]!.kind === 'savepoint' && stack[i]!.name === name) {
          stack.length = i;
          return;
        }
      }
      throw new StoreError('memory', `No savepoint named '${name}'.`);
    },
    remove: (component, eid) => {
      ensureOpen();
      const table = state.tables.get(component.name);
      if (table && table.delete(eid)) {
        noteChange(eid, component.name, true);
      }
    },
    rollback: () => {
      ensureOpen();
      for (let i = stack.length - 1; i >= 0; i--) {
        if (stack[i]!.kind === 'tx') {
          state = stack[i]!.snapshot;
          stack.length = i;
          return;
        }
      }
      // An outermost savepoint opened outside `begin` starts a transaction
      if (stack.length > 0) {
        state = stack[0]!.snapshot;
        stack.length = 0;
        return;
      }
      throw new StoreError('memory', 'No active transaction to roll back.');
    },
    rollbackTo: name => {
      ensureOpen();
      for (let i = stack.length - 1; i >= 0; i--) {
        if (stack[i]!.kind === 'savepoint' && stack[i]!.name === name) {
          state = stack[i]!.snapshot;
          stack.length = i;
          return;
        }
      }
      throw new StoreError('memory', `No savepoint named '${name}'.`);
    },
    savepoint: name => {
      ensureOpen();
      stack.push({ kind: 'savepoint', name, snapshot: cloneState(state) });
    },
    select: (query: StoreQuery, selected: readonly Component[]) => {
      ensureOpen();
      let candidates: Eid[];
      if (query.eids !== undefined) {
        const seen = new Set<Eid>();
        candidates = [];
        for (const eid of query.eids) {
          if (state.entities.has(eid) && !seen.has(eid)) {
            seen.add(eid);
            candidates.push(eid);
          }
        }
      } else {
        candidates = [...state.entities];
      }

      const matched = candidates.filter(eid => {
        for (const name of query.with) {
          if (!state.tables.get(name)?.has(eid)) {
            return false;
          }
        }
        for (const name of query.without) {
          if (state.tables.get(name)?.has(eid)) {
            return false;
          }
        }
        for (const cond of query.where) {
          const row = state.tables.get(cond.name)?.get(eid);
          if (!row) {
            return false;
          }
          if (!matchesCondition(cond, row[cond.prop])) {
            return false;
          }
        }
        return true;
      });

      const orderCols: { col: Column; order: StoreOrder }[] = query.orderBy.map(
        order => {
          const comp = state.definitions.get(order.name);
          const col = comp?.columns.find(c => c.name === order.prop);
          if (!col) {
            throw new TypeError(
              `Component '${order.name}' has no property '${order.prop}'.`
            );
          }
          return { col, order };
        }
      );

      matched.sort((a, b) => {
        for (const { col, order } of orderCols) {
          const table = state.tables.get(order.name);
          const va = table?.get(a)?.[order.prop] ?? null;
          const vb = table?.get(b)?.[order.prop] ?? null;
          if (va === null && vb === null) {
            continue;
          }
          if (va === null) {
            return order.dir === 'asc' ? -1 : 1;
          }
          if (vb === null) {
            return order.dir === 'asc' ? 1 : -1;
          }
          const cmp = compareValues(col, va, vb);
          if (cmp !== 0) {
            return order.dir === 'asc' ? cmp : -cmp;
          }
        }
        return a - b;
      });

      const start = query.offset ?? 0;
      const end = query.limit === undefined ? undefined : start + query.limit;
      const page = matched.slice(start, end);

      return page.map(eid => {
        const data: Record<string, Data> = {};
        for (const comp of selected) {
          const row = state.tables.get(comp.name)?.get(eid);
          if (row !== undefined) {
            data[comp.name] = clone(row);
          }
        }
        return [eid, data] as [Eid, Record<string, Data>];
      });
    },
    setFrameTime: time => {
      ensureOpen();
      state.frameTime = time;
    },
    setWorldId: nextId => {
      ensureOpen();
      state.worldId = normaliseWorldId(nextId);
    },
    systemRuns: () => {
      ensureOpen();
      return new Map(state.systemRuns);
    },
    takeChanges: () => {
      ensureOpen();
      const notes = [...state.changeNotes.values()].sort((a, b) =>
        a.eid !== b.eid
          ? a.eid - b.eid
          : a.name < b.name
            ? -1
            : a.name > b.name
              ? 1
              : 0
      );
      state.changeNotes.clear();
      return notes;
    },
    worldId: () => {
      ensureOpen();
      return state.worldId;
    },
    write: (component, rows) => {
      ensureOpen();
      if (rows.length === 0) {
        return;
      }
      const table = state.tables.get(component.name);
      if (!table) {
        throw new StoreError(
          'unknown_component',
          `Component '${component.name}' is not defined.`
        );
      }
      // Writes replace whole rows, so retaining the first row for each eid
      // is enough to undo the batch, even when an eid occurs several times.
      const previous = new Map<Eid, Data | undefined>();
      const changed = new Set<Eid>();
      try {
        for (const [eid, values] of rows) {
          if (!state.entities.has(eid)) {
            throw new StoreError(
              'unknown_entity',
              `Entity ${eid} does not exist.`
            );
          }
          const nextRow: Data = {};
          component.columns.forEach((col, idx) => {
            const val = values[idx] === undefined ? null : clone(values[idx]);
            if (
              col.type === 'eid' &&
              val !== null &&
              !state.entities.has(val as Eid)
            ) {
              throw new StoreError(
                'constraint',
                `Component '${component.name}' references unknown entity ${String(val)}.`
              );
            }
            nextRow[col.name] = val;
          });
          const prevRow = table.get(eid);
          if (!previous.has(eid)) {
            previous.set(eid, prevRow);
          }
          if (
            prevRow === undefined ||
            !rowEquals(component, prevRow, nextRow)
          ) {
            changed.add(eid);
          }
          table.set(eid, nextRow);
          validateUnique(component, table, 'constraint');
        }
      } catch (error) {
        for (const [eid, row] of previous) {
          if (row === undefined) {
            table.delete(eid);
          } else {
            table.set(eid, row);
          }
        }
        throw error;
      }
      // Leave pending change notes untouched until every row has passed.
      for (const eid of changed) {
        noteChange(eid, component.name, previous.get(eid) !== undefined);
      }
    }
  };
};
