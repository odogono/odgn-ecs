import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'bun:test';

import { defineComponent, s } from '@odgn/ecs/component';
import { composeEDL } from '@odgn/ecs/edl';
import {
  applyReload,
  createReloadSession,
  preflightReload
} from '@odgn/ecs/reload';
import { forkWorld, get, restoreWorld, snapshotWorld } from '@odgn/ecs/store';
import { createWorld } from '@odgn/ecs/world';

import { DatabaseType, registerSqliteBackend } from '../index';

beforeEach(() => {
  registerSqliteBackend();
});

const statsComponent = defineComponent({
  id: 'stats' as const,
  schema: { hp: s.int() }
});

const scriptComponent = defineComponent({
  id: 'script' as const,
  schema: { src: s.string() }
});

const EDL = `
atom thing {
  stats { hp: 10 }
}

atom person : thing {
  script { src: "person.talk" }
}

entity hero : person {
  stats { hp: 20 }
}
`;

describe('Lineage in the database', () => {
  let dir: string | undefined;

  afterEach(() => {
    if (dir) {
      rmSync(dir, { force: true, recursive: true });
    }
  });

  it('commits the authored baseline and rejects plans across reopen, Restore and Fork', async () => {
    dir = mkdtempSync(join(tmpdir(), 'ecs-reload-'));
    const options = { path: join(dir, 'world.db'), type: DatabaseType.BUN };
    const first = await createWorld([statsComponent], options);
    const original = composeEDL('entity hero {stats {hp:10}}');
    first.executeEDL(original);
    const session = createReloadSession(first, { composition: original });
    const edit = preflightReload(session, {
      edl: 'entity hero {stats {hp:15}}'
    });
    if (edit.status !== 'ready') {
      throw new Error(JSON.stringify(edit));
    }
    expect(applyReload(session, edit.plan).status).toBe('applied');
    const pending = preflightReload(session, {
      edl: 'entity hero {stats {hp:20}}'
    });
    if (pending.status !== 'ready') {
      throw new Error(JSON.stringify(pending));
    }
    const snapshot = snapshotWorld(first.store);
    await first.close();
    expect(applyReload(session, pending.plan).status).toBe('stale');
    const restored = restoreWorld(snapshot, undefined, {
      writerGeneration: 2
    }).store;
    const forked = forkWorld(snapshot);
    for (const target of [
      options,
      { backend: restored.backend },
      { backend: forked.backend }
    ]) {
      const world = await createWorld([statsComponent], target);
      try {
        const next = createReloadSession(world, {
          buildComposition: original,
          composition: session.composition
        });
        expect(applyReload(next, pending.plan).status).toBe('stale');
        expect(get(world.store, 1, 'stats')).toEqual({ hp: 15 });
        expect(preflightReload(next, {})).toMatchObject({
          plan: { entities: [{ changes: [] }] },
          status: 'ready'
        });
      } finally {
        await world.close();
      }
    }
  });

  it('keeps Lineage and Script owners when the world is opened again', async () => {
    dir = mkdtempSync(join(tmpdir(), 'ecs-lineage-'));
    const path = join(dir, 'world.db');
    const options = { path, type: DatabaseType.BUN };
    const defs = [statsComponent, scriptComponent];

    const first = await createWorld(defs, options);
    first.executeEDL(EDL, { path: join(dir, 'world.edl') });
    const hero = first.queryAll({ with: ['stats'] })[0]!.id;
    await first.close();

    // opened again without running the EDL
    const second = await createWorld(defs, options);

    expect(second.getEntityLineage(hero)).toEqual(['person']);
    expect(second.getAtomLineage('person')).toEqual(['thing']);
    expect(second.getAtomLineage('thing')).toEqual([]);
    expect(second.getScriptOwners()).toEqual([
      { kind: 'atom', name: 'person', src: join(dir, 'person.talk') }
    ]);
    expect(second.queryAll({ with: ['stats'] })[0]?.stats.hp).toBe(20);
    await second.close();
  });
});
