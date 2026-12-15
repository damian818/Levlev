/**
 * Offline queue: a queued SAVE_ALL used to be replaced outright by the next one.
 * If the newer snapshot no longer contained a row (the pull had just dropped it),
 * that row disappeared for good. Coalescing must union by id instead.
 */
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

const store = new Map<string, string>();
// syncQueue guards on `typeof window`; node has none, so alias it.
(globalThis as any).window = globalThis;
(globalThis as any).localStorage = {
  getItem: (k: string) => (store.has(k) ? store.get(k)! : null),
  setItem: (k: string, v: string) => void store.set(k, String(v)),
  removeItem: (k: string) => void store.delete(k),
  clear: () => store.clear(),
};

const { coalesceSaveAllPayloads, enqueueMutation, getSyncQueue, clearSyncQueue } =
  await import('../src/services/syncQueue.ts');

beforeEach(() => clearSyncQueue());

const tx = (id: string, title = id) => ({ id, title, amount: 1 });

test('a row that only exists in the older payload is kept', () => {
  const merged = coalesceSaveAllPayloads(
    { transactions: [tx('tx-vieja'), tx('tx-solo-en-vieja')], settings: { deletedTxIds: ['tx-a'] } },
    { transactions: [tx('tx-vieja')], settings: { deletedTxIds: ['tx-b'] } },
  );
  const ids = merged.transactions.map((t: any) => t.id).sort();
  assert.deepEqual(ids, ['tx-solo-en-vieja', 'tx-vieja']);
});

test('the newer payload wins per id', () => {
  const merged = coalesceSaveAllPayloads(
    { transactions: [tx('tx-uno', 'viejo')] },
    { transactions: [tx('tx-uno', 'nuevo')] },
  );
  assert.equal(merged.transactions.length, 1);
  assert.equal(merged.transactions[0].title, 'nuevo');
});

test('tombstones are unioned, not replaced', () => {
  const merged = coalesceSaveAllPayloads(
    { transactions: [], settings: { deletedTxIds: ['tx-a'] } },
    { transactions: [], settings: { deletedTxIds: ['tx-b'] } },
  );
  assert.deepEqual(merged.settings.deletedTxIds.sort(), ['tx-a', 'tx-b']);
});

test('coalescing keeps other settings from both payloads', () => {
  const merged = coalesceSaveAllPayloads(
    { transactions: [], settings: { localCurrency: 'ARS', displayCurrency: 'USD' } },
    { transactions: [], settings: { displayCurrency: 'ARS' } },
  );
  assert.equal(merged.settings.localCurrency, 'ARS');
  assert.equal(merged.settings.displayCurrency, 'ARS');
});

test('enqueueing a second SAVE_ALL merges instead of dropping the first', () => {
  enqueueMutation('SAVE_ALL', { transactions: [tx('tx-uno'), tx('tx-dos')], settings: {} });
  enqueueMutation('SAVE_ALL', { transactions: [tx('tx-dos'), tx('tx-tres')], settings: {} });
  const queue = getSyncQueue();
  assert.equal(queue.length, 1);
  const ids = queue[0].payload.transactions.map((t: any) => t.id).sort();
  assert.deepEqual(ids, ['tx-dos', 'tx-tres', 'tx-uno']);
});

test('payloads without transactions do not throw', () => {
  const merged = coalesceSaveAllPayloads({}, {});
  assert.deepEqual(merged.transactions, []);
});
