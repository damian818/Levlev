/**
 * The pull merge must not treat "absent from the cloud" as "deleted".
 *
 * The old rule (commit b2cce80, "STRICT PENDING LOCAL") fixed the Netflix
 * resurrection by discarding local rows missing from the pull. It also destroyed
 * rows whose upload never landed: they were not in the cloud, not in the
 * in-memory set of the new page session, so they were dropped and localStorage
 * was overwritten (Premium Kosher, 2026-12-14).
 *
 * Deletions now leave tombstones (client + delete_transactions RPC + the reject
 * trigger), so absence alone is not evidence of a deletion.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

const store = new Map<string, string>();
(globalThis as any).localStorage = {
  getItem: (k: string) => (store.has(k) ? store.get(k)! : null),
  setItem: (k: string, v: string) => void store.set(k, String(v)),
  removeItem: (k: string) => void store.delete(k),
  clear: () => store.clear(),
};

const { mergeLocalTransactions } = await import('../src/services/syncMerge.ts');

const OWNER = '5dc632bf-bbc6-491c-8ee9-2ab94e51a495';
const tx = (id: string, extra: any = {}) => ({ id, date: '2026-12-14', title: id, amount: 1, currency: 'ARS', category: 'General', account: 'Visa BBVA', type: 'EXPENSE', ...extra }) as any;

test('a local row missing from the pull survives (the Premium Kosher case)', () => {
  const local = tx('tx-nueva');
  const merged = mergeLocalTransactions({
    prev: [local, tx(`${OWNER}_tx-vieja`)],
    remote: [tx(`${OWNER}_tx-vieja`)],
    tombstones: new Set(),
  });
  assert.deepEqual(merged.map((t: any) => t.id).sort(), [local.id, `${OWNER}_tx-vieja`].sort());
});

test('the row keeps surviving across repeated pulls (it is not re-uploaded yet)', () => {
  const local = tx('tx-nueva');
  let state: any[] = [local];
  for (let i = 0; i < 3; i++) {
    state = mergeLocalTransactions({ prev: state, remote: [tx(`${OWNER}_tx-otra`)], tombstones: new Set() });
    assert.equal(state.some((t: any) => t.id === 'tx-nueva'), true);
  }
});

test('tombstoned rows are still discarded (no resurrection)', () => {
  const merged = mergeLocalTransactions({
    prev: [tx('tx-muerta'), tx('tx-viva')],
    remote: [],
    tombstones: new Set(['tx-muerta', `${OWNER}_tx-muerta`]),
  });
  assert.deepEqual(merged.map((t: any) => t.id), ['tx-viva']);
});

test('a tombstone in prefixed form also drops the local clean id', () => {
  const merged = mergeLocalTransactions({
    prev: [tx('tx-muerta')],
    remote: [],
    tombstones: new Set([`${OWNER}_tx-muerta`]),
  });
  assert.equal(merged.length, 0);
});

test('remote wins for the same row and no duplicate is created', () => {
  const merged = mergeLocalTransactions({
    prev: [tx('tx-uno', { title: 'local' }), tx(`${OWNER}_tx-uno`, { title: 'local-prefixed' })],
    remote: [tx(`${OWNER}_tx-uno`, { title: 'cloud' })],
    tombstones: new Set(),
  });
  assert.equal(merged.length, 1);
  assert.equal((merged[0] as any).title, 'cloud');
});

test('pending and queued ids are kept even with keepLocalMissing off', () => {
  const merged = mergeLocalTransactions({
    prev: [tx('tx-pendiente'), tx('tx-encolada'), tx('tx-huerfana')],
    remote: [],
    tombstones: new Set(),
    pendingIds: new Set(['tx-pendiente']),
    queuedIds: new Set(['tx-encolada']),
    keepLocalMissing: false,
  });
  assert.deepEqual(merged.map((t: any) => t.id).sort(), ['tx-encolada', 'tx-pendiente']);
});

test('keepLocalMissing=false reproduces the old data-losing behaviour (documented)', () => {
  const merged = mergeLocalTransactions({
    prev: [tx('tx-nueva')],
    remote: [],
    tombstones: new Set(),
    keepLocalMissing: false,
  });
  assert.equal(merged.length, 0);
});
