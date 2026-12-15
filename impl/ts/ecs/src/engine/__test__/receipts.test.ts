import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, test } from 'bun:test';

import { DatabaseType, createDatabase } from '../../db';
import {
  closeStore,
  component,
  createEntity,
  define,
  get,
  openStore,
  put,
  type StoreError
} from '../../store';
import {
  createEngine,
  getReceipt,
  listReceipts,
  pruneReceipts,
  type StepResult
} from '../index';

const wallet = component('wallet', [{ default: 0, name: 'gold', type: 'int' }]);

describe('step receipts', () => {
  test('lost acknowledgement: crash after commit deduplicates retry after reopen without re-running or notifying', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'odgn-ecs-receipt-'));
    const path = join(dir, 'world.db');

    try {
      const db1 = await createDatabase({ path, type: DatabaseType.BUN });
      const s1 = openStore(db1);
      define(s1, wallet);
      const hero = createEntity(s1);
      put(s1, hero, 'wallet', { gold: 100 });

      let inputRuns = 0;
      const e1 = createEngine(s1, undefined, {
        onStep: () => {
          throw new Error('writer crashed after commit before ack');
        },
        worldTime: 0
      });

      let crashed: unknown;
      try {
        await e1.step(
          step => {
            inputRuns += 1;
            const cur = get(step.store, hero, 'wallet')!.gold as number;
            put(step.store, hero, 'wallet', { gold: cur - 40 });
            return { remaining: cur - 40 };
          },
          {
            at: 1200,
            idempotencyKey: 'buy-sword-1',
            receiptResult: r => ({ paid: 40, remaining: r.remaining })
          }
        );
      } catch (error) {
        crashed = error;
      }
      expect(crashed).toBeInstanceOf(Error);
      expect(inputRuns).toBe(1);
      closeStore(s1);

      // Reopen the SQLite World and retry with the same Idempotency key
      const db2 = await createDatabase({ path, type: DatabaseType.BUN });
      const s2 = openStore(db2);
      define(s2, wallet);
      const notifications: StepResult[] = [];
      let outputCalls = 0;
      const e2 = createEngine(s2, undefined, {
        onStep: r => notifications.push(r),
        output: () => {
          outputCalls += 1;
          return ['should-not-run'];
        }
      });

      const retry = await e2.step(
        step => {
          inputRuns += 1;
          const cur = get(step.store, hero, 'wallet')!.gold as number;
          put(step.store, hero, 'wallet', { gold: cur - 40 });
          return { remaining: cur - 40 };
        },
        {
          at: 5000,
          idempotencyKey: 'buy-sword-1',
          receiptResult: { paid: 999 }
        }
      );

      expect(retry.ok).toBe(true);
      if (retry.ok) {
        expect(retry.deduplicated).toBe(true);
        expect(retry.receipt).toEqual({
          hasResult: true,
          key: 'buy-sword-1',
          result: { paid: 40, remaining: 60 },
          worldTime: 1200
        });
        expect(retry.output as unknown).toEqual({
          changes: [],
          output: undefined,
          result: { paid: 40, remaining: 60 },
          world_time: 1200
        });
      }
      expect(inputRuns).toBe(1);
      expect(outputCalls).toBe(0);
      expect(notifications).toEqual([]);
      expect(e2.worldTime).toBe(1200);
      expect(get(s2, hero, 'wallet')).toEqual({ gold: 60 });
      closeStore(s2);
    } finally {
      rmSync(dir, { force: true, recursive: true });
    }
  });

  test('isolates idempotency keys between separate Worlds on both memory and SQLite', async () => {
    for (const kind of ['memory', 'sqlite'] as const) {
      const open = async () =>
        kind === 'memory'
          ? openStore()
          : openStore(await createDatabase({ type: DatabaseType.BUN }));
      const sA = await open();
      const sB = await open();
      const eA = createEngine(sA);
      const eB = createEngine(sB);

      const rA = await eA.step(() => 'from-A', {
        at: 100,
        idempotencyKey: 'shared-key',
        receiptResult: 'A'
      });
      const rB = await eB.step(() => 'from-B', {
        at: 200,
        idempotencyKey: 'shared-key',
        receiptResult: 'B'
      });

      expect(rA.ok && !rA.deduplicated && rA.receipt?.result === 'A').toBe(
        true
      );
      expect(rB.ok && !rB.deduplicated && rB.receipt?.result === 'B').toBe(
        true
      );
      expect(getReceipt(sA, 'shared-key')?.worldTime).toBe(100);
      expect(getReceipt(sB, 'shared-key')?.worldTime).toBe(200);

      closeStore(sA);
      closeStore(sB);
    }
  });

  test('prunes by keys, beforeWorldTime, and prune-all, and rejects invalid keys/results', async () => {
    for (const kind of ['memory', 'sqlite'] as const) {
      const store =
        kind === 'memory'
          ? openStore()
          : openStore(await createDatabase({ type: DatabaseType.BUN }));
      define(store, wallet);
      const hero = createEntity(store);
      put(store, hero, 'wallet', { gold: 50 });
      const engine = createEngine(store);

      await engine.step(() => 1, { at: 100, idempotencyKey: 'a' });
      await engine.step(() => 2, {
        at: 200,
        idempotencyKey: 'b',
        receiptResult: null
      });
      await engine.step(() => 3, {
        at: 300,
        idempotencyKey: 'c',
        receiptResult: { ok: true }
      });

      expect(listReceipts(store)).toEqual([
        { hasResult: false, key: 'a', worldTime: 100 },
        { hasResult: true, key: 'b', result: null, worldTime: 200 },
        { hasResult: true, key: 'c', result: { ok: true }, worldTime: 300 }
      ]);

      expect(pruneReceipts(store, { beforeWorldTime: 200 })).toBe(1);
      expect(getReceipt(store, 'a')).toBeUndefined();
      expect(getReceipt(store, 'b')).toEqual({
        hasResult: true,
        key: 'b',
        result: null,
        worldTime: 200
      });

      expect(pruneReceipts(store, { keys: ['c'] })).toBe(1);
      expect(listReceipts(store).map(r => r.key)).toEqual(['b']);

      expect(pruneReceipts(store)).toBe(1);
      expect(listReceipts(store)).toEqual([]);

      // Invalid idempotencyKey fails with invalid_value and leaves no receipt
      const badKey = await engine.step(
        s => put(s.store, hero, 'wallet', { gold: 0 }),
        { idempotencyKey: '' }
      );
      expect(badKey.ok).toBe(false);
      if (!badKey.ok) {
        expect((badKey.error as StoreError).code).toBe('invalid_value');
      }
      expect(get(store, hero, 'wallet')).toEqual({ gold: 50 });

      const surrogateKey = await engine.step(() => 1, {
        idempotencyKey: '\uD800'
      });
      expect(surrogateKey.ok).toBe(false);
      if (!surrogateKey.ok) {
        expect((surrogateKey.error as StoreError).code).toBe('invalid_value');
      }

      // Non-JSON receiptResult rolls back the Step and leaves no receipt
      const badResult = await engine.step(
        s => put(s.store, hero, 'wallet', { gold: 0 }),
        {
          idempotencyKey: 'bad-res',
          receiptResult: Number.NaN
        }
      );
      expect(badResult.ok).toBe(false);
      if (!badResult.ok) {
        expect((badResult.error as StoreError).code).toBe('invalid_value');
      }
      expect(get(store, hero, 'wallet')).toEqual({ gold: 50 });
      expect(getReceipt(store, 'bad-res')).toBeUndefined();

      closeStore(store);
    }
  });
});
