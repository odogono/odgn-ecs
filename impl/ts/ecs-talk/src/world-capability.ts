import {
  defineCapability,
  shape,
  type Call,
  type Decimal,
  type HostObject,
  type ObjectKind,
  type SegmentCoordinator,
  type Value
} from '@northtalk/ts/lean';

import type { EntityNative } from './values';

export const ENTITY_KIND = 'entity';
export const ATOM_KIND = 'atom';
export const WORLD_ACCESS_VALUES = new Set<string>([
  'full',
  'read-only',
  'none'
]);
export const WORLD_READ_OPS = ['find', 'named', 'resolve'] as const;
export const COST = { fuel: 1 };
export const ELEMENT_COST = { fuel: 2 };

type Entity = HostObject<EntityNative>;
type Handler<A extends unknown[]> = (call: Call<void>, ...args: A) => Value;

/** Runtime and tooling share the exact same Operation declarations. */
export const defineWorldCapability = (
  entityKind: ObjectKind<EntityNative>,
  coordinator: () => SegmentCoordinator,
  handlers: {
    change: Handler<[Entity, string, Value]>;
    destroy: Handler<[Entity]>;
    find: Handler<[Entity, string]>;
    moveTo: Handler<[Entity, Entity]>;
    named: Handler<[string]>;
    remove: Handler<[Entity, string]>;
    resolve: Handler<[Decimal]>;
    show: (call: Call<void>, actor: Entity, line: string) => void;
  }
) => {
  const entity = shape.object(entityKind);

  return defineCapability(
    'world',
    {
      change: {
        args: [entity, shape.text, shape.any],
        command: true,
        cost: COST,
        do: handlers.change,
        mode: 'immediate',
        segmentBound: true
      },
      // the Handle stays, reading as gone, so a rollback finds it again
      destroy: {
        args: [entity],
        command: true,
        cost: COST,
        do: handlers.destroy,
        mode: 'immediate',
        segmentBound: true
      },
      find: {
        args: [entity, shape.text],
        cost: COST,
        do: handlers.find,
        mode: 'immediate',
        result: shape.listOf(entity)
      },
      moveTo: {
        args: [entity, entity],
        command: true,
        cost: COST,
        do: handlers.moveTo,
        mode: 'immediate',
        segmentBound: true
      },
      named: {
        args: [shape.text],
        cost: COST,
        do: handlers.named,
        mode: 'immediate',
        result: shape.optional(entity)
      },
      remove: {
        args: [entity, shape.text],
        command: true,
        cost: COST,
        do: handlers.remove,
        mode: 'immediate',
        segmentBound: true
      },
      resolve: {
        args: [shape.number],
        cost: COST,
        do: handlers.resolve,
        mode: 'immediate',
        result: shape.optional(entity)
      },
      show: {
        args: [entity, shape.text],
        command: true,
        cost: COST,
        fire: handlers.show,
        mode: 'fire-and-forget',
        segmentBound: true
      }
    },
    { coordinator }
  );
};
