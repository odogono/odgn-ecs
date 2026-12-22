import { describe, expect, test } from 'bun:test';

import {
  begin,
  closeStore,
  component,
  createEntity,
  define,
  exists,
  get,
  openStore,
  put,
  rollback,
  type StoreError
} from '../../store';
import {
  createEngine,
  getReceipt,
  listReceipts,
  pruneReceipts
} from '../index';

const wallet = component('wallet', [{ default: 0, name: 'gold', type: 'int' }]);

describe('step receipts', () => {
  test('isolates idempotency keys between separate memory Worlds', async () => {
    const sA = openStore();
    const sB = openStore();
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

    expect(rA.ok && !rA.deduplicated && rA.receipt?.result === 'A').toBe(true);
    expect(rB.ok && !rB.deduplicated && rB.receipt?.result === 'B').toBe(true);
    expect(getReceipt(sA, 'shared-key')?.worldTime).toBe(100);
    expect(getReceipt(sB, 'shared-key')?.worldTime).toBe(200);

    closeStore(sA);
    closeStore(sB);
  });

  test('prunes by keys, beforeWorldTime, and prune-all, and rejects invalid keys/results', async () => {
    const store = openStore();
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
  });
});

test('a Step inside a Host transaction is refused and leaves it open', async () => {
  const store = openStore();
  const engine = createEngine(store);
  begin(store);
  const eid = createEntity(store);
  let ran = false;
  const step = engine.step(() => {
    ran = true;
  });
  await expect(step).rejects.toMatchObject({ code: 'invalid_transaction' });
  expect(ran).toBe(false);
  expect(exists(store, eid)).toBe(true);
  rollback(store);
  expect(exists(store, eid)).toBe(false);
  expect((await engine.step(() => 1)).ok).toBe(true);
  closeStore(store);
});
