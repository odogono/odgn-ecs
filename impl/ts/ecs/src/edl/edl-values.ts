import {
  StoreError,
  normalise as normaliseComponent,
  stableJson,
  type Data
} from '../store';
import type { Components, GenericEntity } from '../types';
import type { World } from '../world';

const isDate = (value: unknown): value is Date =>
  Object.prototype.toString.call(value) === '[object Date]';

const toStoreInput = (
  data: Record<string, unknown> | null | undefined
): Record<string, unknown> => {
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return (data ?? {}) as Record<string, unknown>;
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(data)) {
    if (v !== undefined) {
      out[k] = isDate(v) ? v.toISOString() : v;
    }
  }
  return out;
};

/**
 * A component's fields as the store normalises them: declared defaults filled,
 * omitted optional properties as null, and unknown or missing required values
 * refused with `StoreError`.
 */
export const normalise = <T extends Components>(
  world: World<T>,
  name: string,
  data: Record<string, unknown> | null | undefined
): Data => {
  const def = world.store.components.get(name);
  if (!def) {
    throw new StoreError('unknown_component', `Unknown component '${name}'.`);
  }
  const values = normaliseComponent(def, toStoreInput(data));
  return Object.fromEntries(def.columns.map((col, i) => [col.name, values[i]]));
};

/**
 * Whether two normalised component values hold the same JSON. They are
 * compared as values, not text: key order and `1` vs `1.0` do not differ.
 */
export const sameValue = (a: Data, b: Data) => stableJson(a) === stableJson(b);

export const isPlayState = <T extends Components>(
  world: World<T>,
  component: string
) => Boolean(world.defs.get(component)?.schema.playState);

/** An entity's components, read back plainly */
export const readComponents = <T extends Components>(
  world: World<T>,
  eid: number
): Record<string, Record<string, unknown> | undefined> =>
  (world.query({
    asProxy: false,
    entity: { id: eid, world } as GenericEntity<T>,
    maybe: [...world.defs.keys()] as (keyof T)[]
  }) ?? {}) as Record<string, Record<string, unknown> | undefined>;

/**
 * The components the EDL gives an entity, normalised as the world stores
 * them, so a later Migration can tell whether they changed since
 */
export const edlValues = <T extends Components>(
  world: World<T>,
  components: Record<string, Record<string, unknown> | undefined>
): Record<string, Data> => {
  const values: Record<string, Data> = {};
  for (const [component, data] of Object.entries(components)) {
    if (data) {
      values[component] = normalise(world, component, data);
    }
  }
  return values;
};
