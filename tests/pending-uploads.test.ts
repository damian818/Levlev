/**
 * Pending uploads: a row created or edited on this device is retried until
 * Supabase confirms it. Before this, the only protection was an in-memory ref,
 * so a row whose upload never landed was discarded by the next pull's merge
 * (Premium Kosher, 2026-12-14: typed, visible on screen, never in the cloud).
 */
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

const store = new Map<string, string>();
(globalThis as any).localStorage = {
  getItem: (k: string) => (store.has(k) ? store.get(k)! : null),
  setItem: (k: string, v: string) => void store.set(k, String(v)),
  removeItem: (k: string) => void store.delete(k),
  clear: () => store.clear(),
};

const {
  cleanTxId,
  getPendingUploadIds,
  addPendingUploadIds,
  clearPendingUploadIds,
  isPendingUpload,
  unionPendingIds,
  resetPendingUploadsForTests,
} = await import('../src/services/pendingUploads.ts');

const OWNER = '5dc632bf-bbc6-491c-8ee9-2ab94e51a495';
const LOCAL = 'tx-1797294670123-zteego0';

beforeEach(() => resetPendingUploadsForTests());

test('cleanTxId strips only the owner prefix', () => {
  assert.equal(cleanTxId(`${OWNER}_${LOCAL}`), LOCAL);
  assert.equal(cleanTxId(LOCAL), LOCAL);
  assert.equal(cleanTxId(''), '');
});

test('an added row is pending in both id forms', () => {
  addPendingUploadIds([LOCAL]);
  const pending = getPendingUploadIds();
  assert.equal(pending.has(LOCAL), true);
  assert.equal(isPendingUpload(LOCAL), true);
  // The same row comes back from a pull with the owner prefix.
  assert.equal(isPendingUpload(`${OWNER}_${LOCAL}`), true);
});

test('pending ids survive a reload (they are persisted, not in memory)', () => {
  addPendingUploadIds([LOCAL]);
  const reread = JSON.parse(store.get('levlev_pending_upload_ids') || '[]');
  assert.deepEqual(reread, [LOCAL]);
});

test('a confirmed row leaves the pending set in every form', () => {
  addPendingUploadIds([LOCAL, 'tx-otro']);
  const after = clearPendingUploadIds([`${OWNER}_${LOCAL}`], OWNER);
  assert.equal(after.has(LOCAL), false);
  assert.equal(after.has(`${OWNER}_${LOCAL}`), false);
  assert.equal(after.has('tx-otro'), true);
});

test('clearing an unknown id is a no-op and empty values are ignored', () => {
  addPendingUploadIds([LOCAL]);
  const after = clearPendingUploadIds([undefined, null, '', 'tx-nope']);
  assert.equal(after.has(LOCAL), true);
});

test('unionPendingIds normalises every list', () => {
  const merged = unionPendingIds([LOCAL], new Set([`${OWNER}_tx-b`]));
  assert.equal(merged.has(LOCAL), true);
  assert.equal(merged.has('tx-b'), true);
  assert.equal(merged.has(`${OWNER}_tx-b`), true);
});

test('the pending set is bounded', () => {
  const many = Array.from({ length: 600 }, (_, i) => `tx-${i}`);
  const after = addPendingUploadIds(many);
  assert.ok(after.size <= 500);
  assert.equal(after.has('tx-599'), true);
});
