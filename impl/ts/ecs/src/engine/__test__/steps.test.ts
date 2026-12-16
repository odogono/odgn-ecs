// Exercise the shared Delivery cases without installing a Script adapter.
import { describe, expect, test } from 'bun:test';

import { backends } from '../../__test__/support/backends';
import { suite } from '../../__test__/support/corpus';
import { createWorld } from '../../world';
import { createEngine } from '../index';

type DeliveryStep = {
  at?: number;
  expect: {
    changes?: unknown[];
    error?: boolean;
    next_deadline?: number | null;
    world_time?: number;
  };
  step: { deliver: { message: string; to: string }[] };
};

type Spec = {
  cases: { name: string; steps: DeliveryStep[] }[];
  edl: string;
  scripts: unknown[] | null;
};

const files = suite<Spec>('steps').filter(([, spec]) => spec.scripts === null);
if (files.length === 0) {
  throw new Error('corpus/steps has no cases without an adapter');
}

for (const backend of backends) {
  describe(backend.name, () => {
    for (const [file, spec] of files) {
      describe(`steps/${file}`, () => {
        for (const c of spec.cases) {
          test(c.name, async () => {
            const world = await createWorld(
              spec.edl,
              await backend.worldOptions()
            );
            try {
              const engine = createEngine(world.store);
              const ids = world.getDefinitionNames();
              for (const { at, expect: expected, step } of c.steps) {
                const deliveries = step.deliver.map(({ message, to }) => {
                  const eid = ids.get(to);
                  if (eid === undefined) {
                    throw new Error(`Unknown entity ${to}`);
                  }
                  return { message, to: eid };
                });
                const result = await engine.step(deliveries, { at });
                expect(result.ok).toBe(!expected.error);
                if (!result.ok) {
                  expect(result.error).toEqual(
                    new Error('Delivery requires an adapter')
                  );
                } else {
                  expect({
                    ...result.output,
                    next_deadline: engine.nextDeadline() ?? null
                  }).toMatchObject(expected);
                }
              }
            } finally {
              await world.close();
            }
          });
        }
      });
    }
  });
}
