import { applyComponentDefaults } from '../component/defaults';
import type { Data } from '../store';
import type { Components, GenericEntity } from '../types';
import type { World } from '../world';

/** JSON with sorted keys, so field order doesn't count as a change */
const stable = (value: unknown): string =>
  JSON.stringify(value, (_key, v: unknown) =>
    v && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(
          Object.entries(v as Record<string, unknown>).sort(([a], [b]) =>
            a.localeCompare(b)
          )
        )
      : v
  );

/** A component's fields as the world would store them, as a structured object */
export const normalise = <T extends Components>(
  world: World<T>,
  name: string,
  data: Record<string, unknown> | null | undefined
): Data => {
  const columns = world.defs.get(name)?.schema.columns ?? [];
  const withDefaults = applyComponentDefaults(world, name, data ?? {});
  return Object.fromEntries(
    columns.map(({ name: field }) => [field, withDefaults[field] ?? null])
  );
};

/**
 * Whether two normalised component values hold the same JSON. They are
 * compared as values, not text: key order and `1` vs `1.0` do not differ.
 */
export const sameValue = (a: Data, b: Data) => stable(a) === stable(b);

export const isPlayState = <T extends Components>(
  world: World<T>,
  component: string
) => Boolean(world.defs.get(component)?.schema.playState);

/** An entity's components, read back plainly */
export const readComponents = <T extends Components>(
  world: World<T>,
  eid: number
) =>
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
