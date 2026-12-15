/**
 * Unit tests for fetchSyncFingerprintWithClient: the cheap "did the cloud
 * change?" probe that gates the multi-MB full pull (Supabase free-plan egress
 * fix).
 *
 * The probe used to count rows with `count: 'exact'`. On production that cost
 * ~9.2 s per probe for 4.3k rows, which made the first sync of a session take
 * 15-60 s and delayed every save behind it (a row typed in that window could be
 * lost). It now uses user_settings.updated_at plus the max id of each
 * append-only table: index lookups, milliseconds.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

const { fetchSyncFingerprintWithClient, SYNC_FINGERPRINT_KEY } = await import('../src/services/supabaseSync.ts');

type ProbeState = {
  updatedAt?: string;
  maxTxId?: string;
  maxDelId?: string;
  failTables?: Set<string>;
};

function makeMockClient(state: ProbeState, opts: { session?: boolean } = {}) {
  const builderFor = (table: string): any => {
    const fail = state.failTables?.has(table) ? { message: `simulated ${table} failure` } : null;
    const rows = table === 'transactions'
      ? (state.maxTxId ? [{ id: state.maxTxId }] : [])
      : table === 'deleted_transactions'
      ? (state.maxDelId ? [{ id: state.maxDelId }] : [])
      : [];
    const result: any = {
      data: table === 'user_settings' && !fail ? { updated_at: state.updatedAt } : (table === 'user_settings' ? null : rows),
      error: fail,
    };
    const b: any = {
      select: (_cols?: string, _opts?: any) => b,
      order: (_col?: string, _opts?: any) => b,
      limit: (_n?: number) => b,
      eq: (_c: string, _v: any) => b,
      maybeSingle: async () => result,
      then: (resolve: any, reject: any) => Promise.resolve(result).then(resolve, reject),
    };
    return b;
  };
  return {
    auth: {
      getSession: async () => ({
        data: { session: opts.session === false ? null : { user: { id: 'user-1' } } },
      }),
    },
    from: (table: string) => builderFor(table),
  } as any;
}

const BASE: ProbeState = { updatedAt: '2026-12-15T01:00:00Z', maxTxId: 'tx-100', maxDelId: 'tx-del-5' };

test('fingerprint is stable when nothing changed', async () => {
  const fp1 = await fetchSyncFingerprintWithClient(makeMockClient(BASE));
  const fp2 = await fetchSyncFingerprintWithClient(makeMockClient(BASE));
  assert.ok(fp1);
  assert.equal(fp1, fp2);
});

test('fingerprint changes when user_settings.updated_at changes', async () => {
  const fp1 = await fetchSyncFingerprintWithClient(makeMockClient(BASE));
  const fp2 = await fetchSyncFingerprintWithClient(makeMockClient({ ...BASE, updatedAt: '2026-12-15T01:01:00Z' }));
  assert.notEqual(fp1, fp2);
});

test('fingerprint changes when a transaction is added', async () => {
  const fp1 = await fetchSyncFingerprintWithClient(makeMockClient(BASE));
  const fp2 = await fetchSyncFingerprintWithClient(makeMockClient({ ...BASE, maxTxId: 'tx-101' }));
  assert.notEqual(fp1, fp2);
});

test('fingerprint changes when a tombstone appears', async () => {
  const fp1 = await fetchSyncFingerprintWithClient(makeMockClient(BASE));
  const fp2 = await fetchSyncFingerprintWithClient(makeMockClient({ ...BASE, maxDelId: 'tx-del-6' }));
  assert.notEqual(fp1, fp2);
});

test('edit in place (max ids unchanged) is still detected via updated_at', async () => {
  // A recategorization or title fix changes no ids: only the settings bump reveals it.
  const fp1 = await fetchSyncFingerprintWithClient(makeMockClient({ ...BASE, updatedAt: '2026-12-15T01:00:00Z' }));
  const fp2 = await fetchSyncFingerprintWithClient(makeMockClient({ ...BASE, updatedAt: '2026-12-15T01:05:00Z' }));
  assert.notEqual(fp1, fp2);
});

test('delete + add leaving the ids unchanged is still detected via updated_at', async () => {
  const fp1 = await fetchSyncFingerprintWithClient(makeMockClient({ ...BASE, updatedAt: '2026-12-15T01:00:00Z' }));
  const fp2 = await fetchSyncFingerprintWithClient(makeMockClient({ ...BASE, updatedAt: '2026-12-15T01:06:00Z' }));
  assert.notEqual(fp1, fp2);
});

test('attachment writes are covered by the settings bump (no attachments probe)', async () => {
  // saveTransactionAttachmentsToSupabase writes user_settings, so updated_at moves.
  const fp1 = await fetchSyncFingerprintWithClient(makeMockClient(BASE));
  const fp2 = await fetchSyncFingerprintWithClient(makeMockClient({ ...BASE, updatedAt: '2026-12-15T01:07:00Z' }));
  assert.notEqual(fp1, fp2);
});

test('returns null when there is no session (caller falls back to full pull)', async () => {
  const client = makeMockClient(BASE, { session: false });
  assert.equal(await fetchSyncFingerprintWithClient(client), null);
});

test('returns null when every probe fails (caller falls back to full pull)', async () => {
  const client = makeMockClient({ failTables: new Set(['user_settings', 'transactions', 'deleted_transactions']) });
  assert.equal(await fetchSyncFingerprintWithClient(client), null);
});

test('a single failing probe degrades to a constant instead of failing the fingerprint', async () => {
  const withFailure: ProbeState = { ...BASE, failTables: new Set(['deleted_transactions']) };
  const fp1 = await fetchSyncFingerprintWithClient(makeMockClient(withFailure));
  const fp2 = await fetchSyncFingerprintWithClient(makeMockClient(withFailure));
  assert.ok(fp1);
  assert.equal(fp1, fp2);
  // The working probes still detect changes.
  const fp3 = await fetchSyncFingerprintWithClient(makeMockClient({ ...withFailure, maxTxId: 'tx-999' }));
  assert.notEqual(fp1, fp3);
});

test('exports the localStorage key used by the gate', () => {
  assert.equal(typeof SYNC_FINGERPRINT_KEY, 'string');
  assert.ok(SYNC_FINGERPRINT_KEY.length > 0);
});
