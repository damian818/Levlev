/**
 * Egress (Supabase free plan): after a save of our own, the cloud fingerprint
 * changes because of us, so every open tab pulled the whole dataset back
 * (~7 MB) on its next 45s tick. rememberFingerprintAfterOwnWrite stores the
 * fresh fingerprint so that tick skips the pull.
 *
 * The store is guarded: it only happens when the newest cloud transaction and
 * tombstone are rows we just uploaded. If another device wrote in the meantime,
 * the newest id is unknown, nothing is stored, and the normal pull still runs.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

const { rememberFingerprintAfterOwnWrite, buildSyncFingerprint, SYNC_FINGERPRINT_KEY } =
  await import('../src/services/supabaseSync.ts');

type CloudState = {
  updatedAt?: string;
  maxTxId?: string | null;
  maxDelId?: string | null;
};

function makeMockClient(state: CloudState) {
  const builderFor = (table: string): any => {
    const rows = table === 'transactions'
      ? (state.maxTxId ? [{ id: state.maxTxId }] : [])
      : table === 'deleted_transactions'
      ? (state.maxDelId ? [{ id: state.maxDelId }] : [])
      : [];
    const result: any = {
      data: table === 'user_settings' ? { updated_at: state.updatedAt } : rows,
      error: null,
    };
    const b: any = {
      select: () => b,
      order: () => b,
      limit: () => b,
      eq: () => b,
      maybeSingle: async () => result,
      then: (resolve: any, reject: any) => Promise.resolve(result).then(resolve, reject),
    };
    return b;
  };
  return {
    auth: { getSession: async () => ({ data: { session: { user: { id: 'user-1' } } } }) },
    from: (table: string) => builderFor(table),
  } as any;
}

function installLocalStorage() {
  const store = new Map<string, string>();
  (globalThis as any).localStorage = {
    getItem: (k: string) => (store.has(k) ? store.get(k)! : null),
    setItem: (k: string, v: string) => { store.set(k, String(v)); },
    removeItem: (k: string) => { store.delete(k); },
    clear: () => store.clear(),
  };
  return store;
}

const USER = 'user-1';

test('stores the fingerprint when the newest rows are the ones we just uploaded', async () => {
  const store = installLocalStorage();
  const state: CloudState = { updatedAt: '2026-12-16T18:00:00Z', maxTxId: `${USER}_tx-new`, maxDelId: null };
  const stored = await rememberFingerprintAfterOwnWrite(
    makeMockClient(state),
    USER,
    new Set(['tx-new', `${USER}_tx-new`]),
    new Set(),
  );
  assert.equal(stored, true);
  assert.equal(store.get(SYNC_FINGERPRINT_KEY), buildSyncFingerprint({
    updatedAt: state.updatedAt,
    maxTxId: state.maxTxId,
    maxTombstoneId: null,
    settingsError: false,
    txError: false,
    tombstoneError: false,
  }));
});

test('does not store when another device added a newer transaction', async () => {
  const store = installLocalStorage();
  store.set(SYNC_FINGERPRINT_KEY, 'previous');
  const stored = await rememberFingerprintAfterOwnWrite(
    makeMockClient({ updatedAt: '2026-12-16T18:00:00Z', maxTxId: `${USER}_tx-other`, maxDelId: null }),
    USER,
    new Set(['tx-mine', `${USER}_tx-mine`]),
    new Set(),
  );
  assert.equal(stored, false);
  assert.equal(store.get(SYNC_FINGERPRINT_KEY), 'previous');
});

test('does not store when another device deleted a transaction we do not know', async () => {
  const store = installLocalStorage();
  store.set(SYNC_FINGERPRINT_KEY, 'previous');
  const stored = await rememberFingerprintAfterOwnWrite(
    makeMockClient({ updatedAt: '2026-12-16T18:00:00Z', maxTxId: `${USER}_tx-mine`, maxDelId: `${USER}_del-other` }),
    USER,
    new Set([`${USER}_tx-mine`]),
    new Set(['del-mine']),
  );
  assert.equal(stored, false);
  assert.equal(store.get(SYNC_FINGERPRINT_KEY), 'previous');
});

test('stores when our own tombstone is the newest deleted row', async () => {
  const store = installLocalStorage();
  const stored = await rememberFingerprintAfterOwnWrite(
    makeMockClient({ updatedAt: '2026-12-16T18:00:00Z', maxTxId: null, maxDelId: `${USER}_del-mine` }),
    USER,
    new Set(),
    new Set(['del-mine', `${USER}_del-mine`]),
  );
  assert.equal(stored, true);
  assert.ok(store.get(SYNC_FINGERPRINT_KEY)?.includes('del-mine'));
});
