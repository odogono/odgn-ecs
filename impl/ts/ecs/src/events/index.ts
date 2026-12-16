import { defineComponent, s, type InferComponentType } from '../component';
import { get as getFromStore, type Condition } from '../store';
import type { Components, EntityWithComponents } from '../types';
import type { World } from '../world';

// Event component definition. An event is due once World time reaches
// `at` (Hero World ADR 0019): events run on World time, not the wall clock.
export const eventComponent = defineComponent({
  id: 'event' as const,
  schema: {
    at: s.float().indexed(),
    payload: s.json(),
    type: s.string().indexed()
  }
});

export type EventComponent = InferComponentType<typeof eventComponent>;
/** An event read back by `getEvents` and friends, with its payload's type */
export type EventComponentWithPayload<TPayload = Record<string, unknown>> =
  EventComponent & { payload: TPayload };

type EventExecProps<
  TComponents extends Components & { event: EventComponent }
> = {
  event: EntityWithComponents<TComponents, 'event'>;
  payload: unknown;
  type: string;
  world: World<TComponents>;
};

type EventWorld = World<Components & { event: EventComponent }>;

const isWildcard = (pattern: string) =>
  pattern.includes('*') || pattern.includes('?') || pattern === '%';

const asciiLower = (s: string) =>
  s.replaceAll(/[A-Z]/g, ch => ch.toLowerCase());

/**
 * Matches an event type against a pattern:
 * - Wildcard patterns (`*` / `?`) preserve SQLite LIKE's ASCII case folding
 *   and match `?` by Unicode code point (`/su`).
 * - Literal entries stay case-sensitive, even when mixed with wildcards.
 */
const compileMatcher = (pattern: string): ((value: string) => boolean) => {
  if (!isWildcard(pattern)) {
    return value => value === pattern;
  }
  const escaped = asciiLower(pattern).replaceAll(
    /[$()+.[\\\]^{|}]/g,
    String.raw`\$&`
  );
  const source = escaped.replaceAll('*', '.*').replaceAll('?', '.');
  const re = new RegExp(`^${source}$`, 'su');
  return value => re.test(asciiLower(value));
};

const storedEventType = (
  world: EventWorld,
  eid: number,
  fallback: string
): string => {
  if (!world.dirtyEntities.get(eid)?.has('event')) {
    return fallback;
  }
  return (
    (getFromStore(world.store, eid, 'event')?.type as string | undefined) ??
    fallback
  );
};

const queryEvents = (
  world: EventWorld,
  type: string | string[],
  { asProxy, dueOnly }: { asProxy: boolean; dueOnly: boolean }
) => {
  const types = Array.isArray(type) ? type : [type];
  if (types.length === 0) {
    return [];
  }

  const where: Condition[] = [];
  if (dueOnly) {
    where.push(['event', 'at', '<=', world.time]);
  }

  const catchAll = types.some(t => t === '*' || t === '%');
  const hasWildcard = !catchAll && types.some(isWildcard);

  // Push exact type filters into StoreQuery.where so indexes are used;
  // only filter types in TypeScript when wildcards are present.
  if (!catchAll && !hasWildcard) {
    where.push(
      types.length === 1
        ? ['event', 'type', '==', types[0]!]
        : ['event', 'type', 'in', types]
    );
  }

  const results = world.queryAll({
    asProxy,
    orderBy: [['event', 'at']],
    where,
    with: ['event'] as const
  });

  if (!hasWildcard) {
    return results;
  }

  const matchers = types.map(compileMatcher);
  return results.filter(e => {
    const storedType = storedEventType(world, e.id, e.event.type);
    return matchers.some(match => match(storedType));
  });
};

/** Events of `type` whose time has come, earliest first */
const dueEvents = (
  world: EventWorld,
  type: string | string[],
  asProxy = true
) => queryEvents(world, type, { asProxy, dueOnly: true });

/**
 * Runs `exec` on each event of `type` that is due by World time, earliest
 * first. An event is deleted after it runs unless `exec` returns false.
 * Events are TypeScript-only (Hero World ADR 0020), so this is a plain function the
 * caller runs when it chooses, not a System.
 *
 * It flushes when done, unless `flush` is false, as in a Frame loop that
 * commits once per Frame. An event it has run is deleted, so a later
 * `runEvents` before that flush doesn't see it.
 */
export const runEvents = <
  TComponents extends Components & { event: EventComponent }
>(
  world: World<TComponents>,
  type: string | string[],
  exec: (props: EventExecProps<TComponents>) => boolean | void,
  { flush = true }: { flush?: boolean } = {}
) => {
  for (const entity of dueEvents(world as unknown as EventWorld, type)) {
    const shouldDelete =
      exec({
        event: entity as unknown as EntityWithComponents<TComponents, 'event'>,
        payload: entity.event.payload,
        type: entity.event.type,
        world
      }) ?? true;
    if (shouldDelete) {
      world.delete(entity);
    }
  }
  if (flush) {
    world.flush();
  }
};

/** Schedule an event for World time `at`, by default now */
export const scheduleEvent = <
  TComponents extends Components & { event: EventComponent } = Components & {
    event: EventComponent;
  }
>(
  world: World<TComponents>,
  type: string,
  payload: unknown,
  at?: number
): EntityWithComponents<TComponents, 'event'> => {
  const event: EventComponent = { at: at ?? world.time, payload, type };
  const e = world.create({ event } as Parameters<typeof world.create>[0]);
  return e as EntityWithComponents<TComponents, 'event'>;
};

const toEvents = <TPayload>(
  entities: { event: EventComponent }[]
): Array<EventComponentWithPayload<TPayload>> =>
  // the caller says what the stored payloads are
  entities.map(e => ({ ...e.event, payload: e.event.payload as TPayload }));

/** The events of `type` that are due */
export const getEvents = <
  TPayload = Record<string, unknown>,
  TComponents extends Components & { event: EventComponent } = Components & {
    event: EventComponent;
  }
>(
  world: World<TComponents>,
  type: string | string[]
) => toEvents<TPayload>(dueEvents(world as unknown as EventWorld, type, false));

/** The events of `type` that are due; the same as `getEvents` */
export const getPendingEvents = getEvents;

/** Every event of `type`, due or not, earliest first */
export const getAllEvents = <
  TPayload = Record<string, unknown>,
  TComponents extends Components & { event: EventComponent } = Components & {
    event: EventComponent;
  }
>(
  world: World<TComponents>,
  type: string | string[]
) =>
  toEvents<TPayload>(
    queryEvents(world as unknown as EventWorld, type, {
      asProxy: false,
      dueOnly: false
    })
  );
