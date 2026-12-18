import { join, resolve } from 'node:path';

import { describe, expect, test } from 'bun:test';

import { createWorld } from '@odgn/ecs/world';

import { createEcsTalk, location, restoreEcsTalk, toValue } from '../lean';

const PACKAGE_ROOT = resolve(import.meta.dir, '../..');

const runFresh = (script: string) => {
  const result = Bun.spawnSync(['bun', '-e', script], {
    cwd: PACKAGE_ROOT,
    stderr: 'pipe',
    stdout: 'pipe'
  });
  if (result.exitCode !== 0) {
    throw new Error(
      `bun -e failed (${result.exitCode}):\n${result.stdout.toString()}${result.stderr.toString()}`
    );
  }
  return result.stdout.toString().trim();
};

describe('@odgn/ecs-talk/lean', () => {
  test('imports without registering NorthTalk stdlib as a side effect', () => {
    const leanPath = JSON.stringify(join(PACKAGE_ROOT, 'src/lean.ts'));
    const out = runFresh(String.raw`
      import { createWorld } from '@odgn/ecs/world';
      import { createEcsTalk, location } from ${leanPath};
      const world = await createWorld([location]);
      const talk = createEcsTalk(world);
      let stdlibLoaded = true;
      try {
        talk.loadScript('check', 'use trim from text\non go\n  return trim(" hi ")\nend go');
      } catch (error) {
        if (!(error instanceof Error) || !error.message.includes('unknown import at 1:15')) {
          throw error;
        }
        stdlibLoaded = false;
      }
      await world.close();
      console.log(JSON.stringify({ stdlibLoaded }));
    `);
    expect(JSON.parse(out)).toEqual({ stdlibLoaded: false });
  });

  test('root @odgn/ecs-talk keeps registering NorthTalk stdlib for backwards compatibility', () => {
    const indexPath = JSON.stringify(join(PACKAGE_ROOT, 'src/index.ts'));
    const out = runFresh(String.raw`
      import { createWorld } from '@odgn/ecs/world';
      import { createEcsTalk, location } from ${indexPath};
      const world = await createWorld([location]);
      const talk = createEcsTalk(world);
      talk.loadScript('check', 'use trim from text\non go\n  return trim(" hi ")\nend go');
      await world.close();
      console.log(JSON.stringify({ stdlibLoaded: true }));
    `);
    expect(JSON.parse(out)).toEqual({ stdlibLoaded: true });
  });

  test('runs Scripts and checkpoints identically via the lean entry point', async () => {
    const world = await createWorld([location]);
    const shown: string[] = [];
    const talk = createEcsTalk(world, {
      onShow: (_eid, text) => {
        shown.push(text);
      }
    });
    const entity = world.create();
    world.flush();
    talk.loadEntityScript(
      entity.id,
      `on greet who
  tell world to show me, "hi " & who
end greet`
    );
    talk.deliver(entity.id, 'greet', [toValue('lean')]);
    talk.pumpUntilIdle(0n);
    expect(shown).toEqual(['hi lean']);

    const checkpoint = talk.save();
    const restored = restoreEcsTalk(world, checkpoint, {
      onShow: (_eid, text) => {
        shown.push(text);
      }
    });
    restored.talk.deliver(entity.id, 'greet', [toValue('again')]);
    restored.talk.pumpUntilIdle(0n);
    expect(shown).toEqual(['hi lean', 'hi again']);
    await world.close();
  });
});
