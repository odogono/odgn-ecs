import { selectWorldEntities } from '../entity';
import {
  components,
  entityGeneration,
  exists,
  get,
  query,
  select,
  type ChangeSetEntry,
  type Component,
  type Data,
  type Eid,
  type OnDelete,
  type QueryOptions,
  type Store,
  type System
} from '../store';
import { changeEntry } from '../store/changes';
import { compareCodePoints } from '../store/query-eval';
import type { Components } from '../types';
import type { World } from '../world';
import { identity, type EntityIdentity } from './identity';
import {
  attach,
  type RecordedChange,
  type Recording,
  type RecordingEntry,
  type RecordingOptions
} from './recording';

export type Inspection<T> = { status: 'busy' } | { status: 'ok'; value: T };
export type Page = { limit?: number; offset?: number };
export type { EntityIdentity } from './identity';
export type {
  Recording,
  RecordingOptions,
  RecordedChange,
  RecordedSystem,
  RecordedOutcome,
  RecordedTransaction,
  RecordingEntry,
  RecordingPage
} from './recording';
export type InspectedEntity = EntityIdentity & {
  components: Record<string, Data>;
  definitionName: string | null;
  lineage: string[];
  /** Only pending Components. A null previous value means a pending addition. */
  storedBeforePending: Record<string, Data | null>;
};

export type InspectedChange = {
  component: string;
  data: Data | null;
  id: Eid;
  kind: ChangeSetEntry[2];
  /** The original Entity for a removal, the resulting Entity otherwise. */
  lifetime: string;
};

export type InspectedClocks = {
  engineWorldTimeMs: number;
  frameTimeMs: number;
};

export type InspectedSchedule = {
  every: number;
  name: string;
  nextDue: number | null;
  /** Arming or run time, null for an unseen System. */
  recordedAt: number | null;
  timeSource: 'caller' | 'engine';
};

export type ReferenceDirection = 'incoming' | 'outgoing';
export type InspectedReference = {
  component: string;
  /** The holder's Component has a pending write, possibly to another property. */
  componentPending: boolean;
  holder: EntityIdentity;
  onDelete: OnDelete;
  property: string;
  /** A pending write can name an absent Entity, which has no lifetime. */
  target: EntityIdentity | { id: Eid; lifetime: null };
  targetPendingDeletion: boolean;
};

type Source<T extends Components> = Store | World<T>;
type View<T extends Components> = { store: Store; world?: World<T> };

const read = <T extends Components, R>(
  source: Source<T>,
  inspect: (view: View<T>) => R
): Inspection<R> => {
  const view =
    'store' in source
      ? { store: source.store, world: source }
      : { store: source };
  return view.store.transactions.busy
    ? { status: 'busy' }
    : { status: 'ok', value: inspect(view) };
};

const page = ({ limit = 100, offset = 0 }: Page) => {
  if (
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    !Number.isSafeInteger(limit) ||
    limit < 0 ||
    !Number.isSafeInteger(offset + limit)
  ) {
    throw new TypeError('Invalid inspection offset or limit');
  }
  return { limit, offset };
};

/** @internal Shared with optional adapters after their busy check. */
export { page as inspectionPage };

/** @internal Identify a Handle by its original generation, even after retirement. */
export const identityAtGeneration = (
  store: Store,
  id: Eid,
  generation: number
) => identity(store, id, generation);

/** Record committed changes and, with `systems: true`, System executions. */
export function startRecording<T extends Components>(
  source: Source<T>,
  options?: RecordingOptions & { systems?: false }
): Inspection<Recording<RecordedChange>>;
export function startRecording<T extends Components>(
  source: Source<T>,
  options?: RecordingOptions
): Inspection<Recording<RecordingEntry>>;
export function startRecording<T extends Components>(
  source: Source<T>,
  options: RecordingOptions = {}
): Inspection<Recording<RecordingEntry>> {
  return read(source, ({ store }) => attach(store, options));
}

/** Detached Component Definitions in ascending name order. */
export const inspectDefinitions = <T extends Components>(
  source: Source<T>,
  options: Page = {}
): Inspection<Component[]> =>
  read(source, ({ store }) => {
    const { limit, offset } = page(options);
    const names = [...store.components.keys()]
      .sort()
      .slice(offset, offset + limit);
    return structuredClone(names.map(name => store.components.get(name)!));
  });

// Selecting no columns applies pending membership and ordering without
// refreshing the World's cache or constructing Component proxies.
const matchingIds = <T extends Components>(
  { store, world }: View<T>,
  options: QueryOptions
) =>
  world
    ? selectWorldEntities(world, [], options).map(entity => entity.id)
    : query(store, options);

/** Page through matching identities without loading tracked Components. */
export const inspectEntities = <T extends Components>(
  source: Source<T>,
  options: QueryOptions = {}
): Inspection<EntityIdentity[]> =>
  read(source, view =>
    matchingIds(view, { ...options, ...page(options) }).map(id =>
      identity(view.store, id)
    )
  );

const overlayPending = <T extends Components>(
  world: World<T> | undefined,
  id: Eid,
  stored: Record<string, Data>
) => {
  const values = { ...stored };
  const storedBeforePending: Record<string, Data | null> = {};
  if (world) {
    const cache = world.entityCache.get(id);
    for (const key of world.dirtyEntities.get(id) ?? []) {
      const name = String(key);
      const entry = cache?.[key];
      if (entry) {
        storedBeforePending[name] = stored[name] ?? null;
        if (entry.data === null) {
          delete values[name];
        } else {
          values[name] = entry.data as Data;
        }
      }
    }
  }
  return { storedBeforePending, values };
};

/** Read one Entity, including its live EDL identity. Missing Entities return null. */
export const inspectEntity = <T extends Components>(
  source: Source<T>,
  id: Eid
): Inspection<InspectedEntity | null> =>
  read(source, ({ store, world }) => {
    if (world?.entitiesToDelete.has(id) || !exists(store, id)) {
      return null;
    }
    const { storedBeforePending, values } = overlayPending(
      world,
      id,
      components(store, id)
    );
    const definition = values.edl_definition?.name;
    return structuredClone({
      ...identity(store, id),
      components: values,
      definitionName: typeof definition === 'string' ? definition : null,
      lineage: store.backend.edl.entityLineage(id),
      storedBeforePending
    });
  });

const referenceColumns = (store: Store) =>
  [...store.components.values()]
    .flatMap(({ columns, name }) =>
      columns
        .filter(column => column.type === 'eid')
        .map(({ name: property, onDelete }) => ({
          component: name,
          onDelete,
          property
        }))
    )
    .sort(
      (a, b) =>
        compareCodePoints(a.component, b.component) ||
        compareCodePoints(a.property, b.property)
    );

const validId = (value: unknown): value is Eid =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0;

const referenceRows = function* <T extends Components>(
  view: View<T>,
  id: Eid,
  direction: ReferenceDirection,
  count: number
) {
  const { store, world } = view;
  const columns = referenceColumns(store);
  if (direction === 'incoming') {
    // Query only matching holders. The target may be pending deletion.
    for (const column of columns) {
      const holders = matchingIds(view, {
        limit: count,
        where: [[column.component, column.property, id]]
      });
      for (const holder of holders) {
        yield { column, holder, target: id };
      }
      count -= holders.length;
      if (!count) {
        return;
      }
    }
    return;
  }

  if (world?.entitiesToDelete.has(id)) {
    return;
  }
  const names = columns.map(column => column.component);
  const row = select(store, names, { eids: [id] })[0];
  if (row) {
    const { values } = overlayPending(world, id, row[1]);
    for (const column of columns) {
      const target = values[column.component]?.[column.property];
      if (validId(target)) {
        yield { column, holder: id, target };
      }
    }
  }
};

/** One hop, ordered by Component name, property and holder ID. */
export const inspectReferences = <T extends Components>(
  source: Source<T>,
  id: Eid,
  direction: ReferenceDirection,
  options: Page = {}
): Inspection<InspectedReference[]> =>
  read(source, view => {
    const { limit, offset } = page(options);
    if (!validId(id)) {
      throw new TypeError('Invalid Reference Entity ID');
    }
    if (direction !== 'incoming' && direction !== 'outgoing') {
      throw new TypeError('Invalid Reference direction');
    }
    if (limit === 0) {
      return [];
    }

    const { store, world } = view;
    const result: InspectedReference[] = [];
    const rows = referenceRows(view, id, direction, offset + limit);
    let skipped = 0;
    for (const { column, holder, target } of rows) {
      if (skipped < offset) {
        skipped++;
        continue;
      }
      const componentPending =
        world?.dirtyEntities.get(holder)?.has(column.component) ?? false;
      result.push({
        ...column,
        componentPending,
        holder: identity(store, holder),
        target:
          componentPending && !exists(store, target)
            ? { id: target, lifetime: null }
            : identity(store, target),
        targetPendingDeletion: world?.entitiesToDelete.has(target) ?? false
      });
      if (result.length === limit) {
        break;
      }
    }
    return result;
  });

/** Page through the Store's net changes, excluding pending World writes. */
export const inspectChanges = <T extends Components>(
  source: Source<T>,
  options: Page = {}
): Inspection<InspectedChange[]> =>
  read(source, ({ store }) => {
    const { limit, offset } = page(options);
    if (!limit) {
      return [];
    }
    const result: InspectedChange[] = [];
    let skipped = 0;
    for (const note of store.backend.peekChanges()) {
      const entry = changeEntry(store, note, get);
      if (!entry) {
        continue;
      }
      if (skipped < offset) {
        skipped++;
        continue;
      }
      const [id, component, kind, data] = entry;
      const generation =
        kind === 'removed'
          ? store.transactions.removalGeneration(id)
          : entityGeneration(store, id);
      result.push({
        ...identity(store, id, generation),
        component,
        data,
        kind
      });
      if (result.length === limit) {
        break;
      }
    }
    return result;
  });

/** The stored engine World clock and the independent TypeScript Frame clock. */
export const inspectClocks = <T extends Components>(
  source: Source<T>
): Inspection<InspectedClocks> =>
  read(source, ({ store }) => ({
    engineWorldTimeMs: store.backend.engine.worldTime(),
    frameTimeMs: store.backend.frameTime()
  }));

/** In Host order. The Store saves times by name, so the Host supplies their source and intervals. */
export const inspectSchedules = <T extends Components>(
  source: Source<T>,
  systems: readonly Pick<System, 'name' | 'every'>[],
  timeSource: InspectedSchedule['timeSource'],
  options: Page = {}
): Inspection<InspectedSchedule[]> =>
  read(source, ({ store }) => {
    const { limit, offset } = page(options);
    if (timeSource !== 'caller' && timeSource !== 'engine') {
      throw new TypeError('Invalid System time source');
    }
    const times = store.backend.systemRuns();
    return systems.slice(offset, offset + limit).map(({ every, name }) => {
      const recordedAt = times.get(name) ?? null;
      return {
        every,
        name,
        nextDue: recordedAt === null ? null : recordedAt + every,
        recordedAt,
        timeSource
      };
    });
  });
