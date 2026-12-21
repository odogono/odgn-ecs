// Exercise the shared Delivery and World-time cases without installing a Script adapter.
import { describe, expect, test } from 'bun:test';

import { backends } from '../../__test__/support/backends';
import { suite } from '../../__test__/support/corpus';
import { createWorld } from '../../world';
import {
  createEngine,
  removeTimer,
  scheduleTimer,
  storedWorldTime,
  type StepResult
} from '../index';

type StepExpect = {
  argument_error?: boolean;
  changes?: unknown[];
  error?: boolean;
  next_deadline?: number | null;
  stored_world_time?: number;
  world_time?: number;
};

type CaseStep =
  | {
      advance: number;
      expect: StepExpect | StepExpect[];
      next_deadline?: number | null;
      stored_world_time?: number;
      world_time?: number;
    }
  | {
      at?: number;
      expect: StepExpect;
      step: { deliver: { message: string; to: string }[] };
    }
  | {
      expect: StepExpect;
      schedule_timer: {
        at: number;
        message: string;
        name: string;
        owner: string;
        script: string;
      };
    };

type Spec = {
  cases: {
    expect_init_error?: 'argument_error';
    name: string;
    steps: CaseStep[];
    world_time?: number;
  }[];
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
              const emitted: StepResult[] = [];
              const engineOpts = {
                onStep: (r: StepResult) => emitted.push(r),
                timers: {
                  host: (
                    step: { store: typeof world.store },
                    timer: { id: number }
                  ) => {
                    removeTimer(step.store, timer);
                  }
                },
                ...(c.world_time === undefined
                  ? {}
                  : { worldTime: c.world_time })
              };
              if (c.expect_init_error === 'argument_error') {
                expect(() =>
                  createEngine(world.store, undefined, engineOpts)
                ).toThrow(TypeError);
                expect(storedWorldTime(world.store)).toBe(0);
                return;
              }
              const engine = createEngine(world.store, undefined, engineOpts);
              const ids = world.getDefinitionNames();
              for (const s of c.steps) {
                if ('step' in s) {
                  const deliveries = s.step.deliver.map(({ message, to }) => {
                    const eid = ids.get(to);
                    if (eid === undefined) {
                      throw new Error(`Unknown entity ${to}`);
                    }
                    return { message, to: eid };
                  });
                  if (s.expect.argument_error) {
                    await expect(
                      engine.step(deliveries, { at: s.at })
                    ).rejects.toThrow(TypeError);
                    expect(emitted.splice(0)).toEqual([]);
                    if (s.expect.world_time !== undefined) {
                      expect(engine.worldTime).toBe(s.expect.world_time);
                    }
                    if (s.expect.stored_world_time !== undefined) {
                      expect(storedWorldTime(world.store)).toBe(
                        s.expect.stored_world_time
                      );
                    }
                  } else {
                    const result = await engine.step(deliveries, { at: s.at });
                    emitted.splice(0);
                    expect(result.ok).toBe(!s.expect.error);
                    if (!result.ok) {
                      expect(result.error).toEqual(
                        new Error('Delivery requires an adapter')
                      );
                    } else {
                      const actual = {
                        ...result.output,
                        next_deadline: engine.nextDeadline() ?? null,
                        stored_world_time: storedWorldTime(world.store)
                      };
                      expect(actual).toMatchObject(s.expect);
                    }
                  }
                } else if ('schedule_timer' in s) {
                  const t = s.schedule_timer;
                  const owner = ids.get(t.owner);
                  if (owner === undefined) {
                    throw new Error(`Unknown entity ${t.owner}`);
                  }
                  if (s.expect.argument_error) {
                    expect(() =>
                      scheduleTimer(world.store, { ...t, owner })
                    ).toThrow(TypeError);
                  } else {
                    scheduleTimer(world.store, { ...t, owner });
                  }
                  if ('next_deadline' in s.expect) {
                    expect(engine.nextDeadline() ?? null).toBe(
                      s.expect.next_deadline ?? null
                    );
                  }
                } else if (
                  !Array.isArray(s.expect) &&
                  s.expect.argument_error
                ) {
                  await expect(engine.advance(s.advance)).rejects.toThrow(
                    TypeError
                  );
                  expect(emitted.splice(0)).toEqual([]);
                  if (s.expect.world_time !== undefined) {
                    expect(engine.worldTime).toBe(s.expect.world_time);
                  }
                  if (s.expect.stored_world_time !== undefined) {
                    expect(storedWorldTime(world.store)).toBe(
                      s.expect.stored_world_time
                    );
                  }
                } else {
                  await engine.advance(s.advance);
                  const ran = emitted.splice(0);
                  const expected = s.expect as StepExpect[];
                  expect(ran.length).toBe(expected.length);
                  ran.forEach((result, i) => {
                    expect(result.ok).toBe(true);
                    if (result.ok) {
                      expect(result.output).toMatchObject(expected[i]!);
                    }
                  });
                  if (s.world_time !== undefined) {
                    expect(engine.worldTime).toBe(s.world_time);
                  }
                  if (s.stored_world_time !== undefined) {
                    expect(storedWorldTime(world.store)).toBe(
                      s.stored_world_time
                    );
                  }
                  if ('next_deadline' in s) {
                    expect(engine.nextDeadline() ?? null).toBe(
                      s.next_deadline ?? null
                    );
                  }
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
