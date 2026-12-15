/**
 * Two things that made a row typed into the app never reach Supabase:
 *
 * 1. The change probe counted rows with `count: 'exact'` on transactions. On
 *    production that took ~9.2 s per probe, so the first sync of a session took
 *    15-60 s and the autosave (gated on hasInitialSynced) waited that long.
 *    The cheap fingerprint uses index lookups instead.
 *
 * 2. The delta upsert writes only the rows this device created/edited and
 *    confirms them. A missing session must NOT look like success, or the row
 *    leaves the pending set without ever being written.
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

const { buildSyncFingerprint, fetchSyncFingerprintWithClient, upsertTransactionsToSupabase } =
  await import('../src/services/supabaseSync.ts');

const OWNER = '5dc632bf-bbc6-491c-8ee9-2ab94e51a495';

function makeClient(state: {
  updatedAt?: string;
  maxTx?: string;
  tombstones?: string[];
  session?: any;
  failUpsert?: boolean;
}) {
  const calls: string[] = [];
  const rows = new Map<string, any>();
  const from = (table: string) => {
    const b: any = {};
    let sawIn = false;
    b.select = (cols?: string, opts?: any) => {
      calls.push(`${table}.select:${cols}${opts && opts.count ? ':count' : ''}`);
      return b;
    };
    b.order = () => b;
    b.limit = () => b;
    b.eq = () => b;
    b.update = () => b;
    b.maybeSingle = async () => ({
      data: table === 'user_settings' ? { updated_at: state.updatedAt ?? '2026-12-15T01:00:00+00:00' } : null,
      error: null,
    });
    b.upsert = async (payload: any) => {
      calls.push(`${table}.upsert`);
      if (state.failUpsert) return { error: { message: 'boom' } };
      (Array.isArray(payload) ? payload : [payload]).forEach((r: any) => rows.set(r.id, r));
      return { error: null };
    };
    b.in = async (_col: string, ids: string[]) => {
      sawIn = true;
      return { data: ids.filter((id) => rows.has(id)).map((id) => ({ id })), error: null };
    };
    b.then = (resolve: any, reject: any) => {
      let result: any = { data: [], error: null };
      if (table === 'deleted_transactions') result = { data: (state.tombstones || []).map((id) => ({ id })), error: null };
      else if (table === 'transactions' && !sawIn) result = { data: state.maxTx ? [{ id: state.maxTx }] : [], error: null };
      return Promise.resolve(result).then(resolve, reject);
    };
    return b;
  };
  const client: any = {
    auth: { getSession: async () => ({ data: { session: state.session === undefined ? { user: { id: OWNER } } : state.session }, error: null }) },
    from,
    calls,
    rows,
  };
  return client;
}

const tx = (id: string) => ({ id, date: '2026-12-14', title: 'Premium Kosher', amount: 74458, currency: 'ARS', category: 'Alimentos y Bebidas', account: 'Visa BBVA', type: 'EXPENSE' }) as any;

beforeEach(() => store.clear());

test('fingerprint changes with the settings timestamp', () => {
  const a = buildSyncFingerprint({ updatedAt: 't1', maxTxId: 'x', maxTombstoneId: 'y' });
  const b = buildSyncFingerprint({ updatedAt: 't2', maxTxId: 'x', maxTombstoneId: 'y' });
  assert.notEqual(a, b);
});

test('fingerprint changes when a row is added or a tombstone appears', () => {
  const base = { updatedAt: 't1', maxTxId: 'x', maxTombstoneId: 'y' };
  assert.notEqual(buildSyncFingerprint(base), buildSyncFingerprint({ ...base, maxTxId: 'x2' }));
  assert.notEqual(buildSyncFingerprint(base), buildSyncFingerprint({ ...base, maxTombstoneId: 'y2' }));
});

test('a failing probe degrades to a constant instead of a false change', () => {
  const base = { updatedAt: 't1', maxTxId: 'x', maxTombstoneId: 'y' };
  assert.equal(buildSyncFingerprint({ ...base, txError: true }), buildSyncFingerprint({ ...base, txError: true }));
  assert.notEqual(buildSyncFingerprint({ ...base, txError: true }), buildSyncFingerprint(base));
});

test('the fingerprint probe issues no exact counts', async () => {
  const client = makeClient({ maxTx: `${OWNER}_tx-a`, tombstones: ['tx-muerta'] });
  const fp = await fetchSyncFingerprintWithClient(client);
  assert.ok(fp && fp.includes('tx-'));
  assert.equal(client.calls.some((c: string) => c.includes(':count')), false, client.calls.join(','));
});

test('fingerprint returns null when every probe fails', async () => {
  const client: any = {
    auth: { getSession: async () => ({ data: { session: { user: { id: OWNER } } }, error: null }) },
    from: () => ({
      select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: null, error: { message: 'x' } }) }), order: () => ({ limit: async () => ({ data: null, error: { message: 'x' } }) }) }),
    }),
  };
  assert.equal(await fetchSyncFingerprintWithClient(client), null);
});

test('delta upsert writes the row and confirms it', async () => {
  const client = makeClient({});
  const result = await upsertTransactionsToSupabase([tx('tx-nueva')], { client, userId: OWNER });
  assert.equal(result.ok, true);
  assert.deepEqual(result.confirmed, [`${OWNER}_tx-nueva`]);
  assert.deepEqual(result.missing, []);
  assert.equal(client.rows.has(`${OWNER}_tx-nueva`), true);
});

test('delta upsert without a session is a failure, never a silent success', async () => {
  const client = makeClient({ session: null });
  const result = await upsertTransactionsToSupabase([tx('tx-nueva')], { client, userId: undefined as any });
  assert.equal(result.ok, false);
  assert.deepEqual(result.missing, ['tx-nueva']);
  assert.equal(client.rows.size, 0);
});

test('delta upsert reports the row as missing when the write fails', async () => {
  const client = makeClient({ failUpsert: true });
  const result = await upsertTransactionsToSupabase([tx('tx-nueva')], { client, userId: OWNER });
  assert.equal(result.ok, false);
  assert.deepEqual(result.missing, ['tx-nueva']);
});

test('delta upsert does not resurrect a tombstoned row', async () => {
  const client = makeClient({ tombstones: ['tx-muerta'] });
  const result = await upsertTransactionsToSupabase([tx('tx-muerta')], { client, userId: OWNER });
  assert.equal(result.ok, true);
  assert.equal(client.rows.size, 0);
});
