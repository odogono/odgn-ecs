import { describe, expect, test } from 'bun:test';

import { backends } from '../../__test__/support/backends';
import { transferCases } from '../../__test__/support/transfer';
import { defineComponent, s } from '../../component';
import { executeEDL, migrateEDL } from '../../edl';
import { createEngine } from '../../engine';
import { createWorld } from '../../world';
import {
  closeStore,
  component,
  createEntity,
  define,
  entities,
  forkWorld,
  get,
  put,
  restoreWorld,
  snapshotWorld,
  worldId,
  type StoreError
} from '../index';

for (const backend of backends) {
  transferCases(backend);
}

describe('World transfer details (memory)', () => {
  test('preserves EDL history and excludes pending World writes', async () => {
    const described = defineComponent({
      id: 'described' as const,
      schema: { name: s.string() }
    });
    const source = await createWorld([described]);
    executeEDL(
      source,
      `
      atom room { described { name: "Room" } }
      entity hall : room { described { name: "Hall" } }
      `
    );
    source.flush();

    // Pending uncommitted write in World proxy must NOT enter snapshot
    const hall = source.query({ with: ['described'] })!;
    hall.described.name = 'Unflushed';

    const snap = snapshotWorld(source.store);
    const { store: restoredStore } = restoreWorld(snap, undefined, {
      writerGeneration: 2
    });
    const restored = await createWorld([described], {
      backend: restoredStore.backend
    });

    expect(get(restored.store, hall.id, 'described')).toEqual({ name: 'Hall' });
    expect(restored.getAtomLineage('room')).toEqual([]);
    expect(restored.getEntityLineage(hall.id)).toEqual(['room']);
    expect(restored.getDefinitionNames().get('hall')).toBe(hall.id);

    // EDL Migration still recognises live vs EDL state on the restored World
    const plan = migrateEDL(
      restored,
      `
      atom room { described { name: "Room" } }
      entity hall : room { described { name: "Grand Hall" } }
      `
    );
    expect(plan.updated).toHaveLength(1);
    expect(get(restored.store, hall.id, 'described')).toEqual({
      name: 'Grand Hall'
    });

    await source.close();
    await restored.close();
  });

  test('Restore limits deduplication to receipts in saved state; Fork clears receipts', async () => {
    const wallet = component('wallet', [
      { default: 0, name: 'gold', type: 'int' }
    ]);
    const source = await backends[0]!.open();
    define(source, wallet);
    const hero = createEntity(source);
    put(source, hero, 'wallet', { gold: 100 });

    const eng1 = createEngine(source);
    await eng1.step(step => put(step.store, hero, 'wallet', { gold: 80 }), {
      at: 100,
      idempotencyKey: 'k-before',
      receiptResult: 'before'
    });

    const backup = snapshotWorld(source);

    // A later Step commits after the backup
    await eng1.step(step => put(step.store, hero, 'wallet', { gold: 50 }), {
      at: 200,
      idempotencyKey: 'k-after',
      receiptResult: 'after'
    });

    // Restore from backup: k-before deduplicates, k-after is NOT in saved state
    const { store: restored } = restoreWorld(backup, undefined, {
      writerGeneration: 2
    });
    const engR = createEngine(restored);
    const rBefore = await engR.step(
      () => {
        throw new Error('must not re-run');
      },
      { idempotencyKey: 'k-before' }
    );
    expect(rBefore.ok && rBefore.deduplicated).toBe(true);

    let ranAfter = 0;
    const rAfter = await engR.step(
      () => {
        ranAfter += 1;
      },
      { at: 300, idempotencyKey: 'k-after' }
    );
    expect(rAfter.ok && !rAfter.deduplicated && ranAfter === 1).toBe(true);

    // Fork from backup: even k-before is cleared and executes fresh
    const forked = forkWorld(backup);
    const engF = createEngine(forked);
    let ranFork = 0;
    const rFork = await engF.step(
      () => {
        ranFork += 1;
      },
      { at: 300, idempotencyKey: 'k-before' }
    );
    expect(rFork.ok && !rFork.deduplicated && ranFork === 1).toBe(true);

    closeStore(source);
    closeStore(restored);
    closeStore(forked);
  });

  test('validates snapshot engine records before writing to destination', async () => {
    const source = await backends[0]!.open();
    const snap = snapshotWorld(source);
    snap.engine.receipts.push({
      hasResult: false,
      key: '',
      worldTime: 0
    });
    let code: string | undefined;
    try {
      restoreWorld(snap, undefined, { writerGeneration: 2 });
    } catch (error) {
      code = (error as StoreError).code;
    }
    expect(code).toBe('invalid_value');

    const overWorldTime = snapshotWorld(source);
    overWorldTime.engine.worldTime = 8_060_514_454_741;
    expect(() =>
      restoreWorld(overWorldTime, undefined, { writerGeneration: 2 })
    ).toThrow(/worldTime/);

    const overTimer = snapshotWorld(source);
    overTimer.engine.timers.push({
      args: '[]',
      at: 9_007_199_254_740_001,
      id: 1,
      message: 'ring',
      name: 'late',
      owner: 1,
      script: 'host'
    });
    expect(() =>
      restoreWorld(overTimer, undefined, { writerGeneration: 2 })
    ).toThrow(/timer at/i);

    closeStore(source);
  });

  test('failed Restore rolls back destination World ID and leaves destination empty', async () => {
    const source = await backends[0]!.open();
    define(source, component('tag', [{ name: 'label', type: 'string' }]));
    const eid = createEntity(source);
    put(source, eid, 'tag', { label: 'ok' });
    const snap = snapshotWorld(source);
    // Corrupt a component row so loadSnapshot fails mid-transaction after setWorldId
    snap.data.tag = [[eid, { label: 123 as unknown as string }]];

    const dest = await backends[0]!.open();
    const destIdBefore = worldId(dest);
    let code: string | undefined;
    try {
      restoreWorld(snap, dest, { writerGeneration: 2 });
    } catch (error) {
      code = (error as StoreError).code;
    }
    expect(code).toBe('invalid_value');
    expect(worldId(dest)).toBe(destIdBefore);
    expect(entities(dest)).toEqual([]);

    closeStore(source);
    closeStore(dest);
  });
});
