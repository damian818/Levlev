/**
 * Egress (Supabase free plan): the pull used to download every receipt image
 * three times - the transactions.attachments JSON column, the
 * transaction_attachments.data_url column and user_settings.txAttachments.
 * On production those bytes were ~65% of a ~7 MB pull.
 *
 * The pull now asks for metadata only; the attachments modal fetches the image
 * bytes when it opens. These tests pin the column lists so a future edit cannot
 * quietly put the base64 back into the pull.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

const { fetchUserDataWithClient } = await import('../src/services/supabaseSync.ts');

type Call = { table: string; columns: string };

function makeRecordingClient(rows: Record<string, any[]> = {}) {
  const calls: Call[] = [];
  const builderFor = (table: string): any => {
    const state: Call = { table, columns: '' };
    calls.push(state);
    const data = rows[table] ?? [];
    const result: any = { data, error: null, count: data.length };
    const b: any = {
      select: (cols?: string) => { state.columns = String(cols ?? ''); return b; },
      order: () => b,
      limit: () => b,
      eq: () => b,
      in: () => b,
      range: () => b,
      maybeSingle: async () => ({ data: data[0] ?? null, error: null }),
      then: (resolve: any, reject: any) => Promise.resolve(result).then(resolve, reject),
    };
    return b;
  };
  return {
    calls,
    auth: { getSession: async () => ({ data: { session: { user: { id: 'user-1' } } } }) },
    from: (table: string) => builderFor(table),
  } as any;
}

test('the pull does not ask for transaction attachment images', async () => {
  const client = makeRecordingClient({ transactions: [{ id: 'user-1_tx-1', date: '2026-12-01', title: 'X' }] });
  await fetchUserDataWithClient(client);

  const txSelect = client.calls.filter((c: Call) => c.table === 'transactions').map((c: Call) => c.columns);
  assert.ok(txSelect.length > 0, 'transactions is read by the pull');
  txSelect.forEach((cols: string) => {
    assert.ok(!/(^|,)attachments(,|$)/.test(cols), `transactions select must not include attachments, got: ${cols}`);
    assert.ok(!cols.includes('*'), `transactions select must be explicit, got: ${cols}`);
  });

  const attSelect = client.calls.filter((c: Call) => c.table === 'transaction_attachments').map((c: Call) => c.columns);
  assert.ok(attSelect.length > 0, 'attachments metadata is still read');
  attSelect.forEach((cols: string) => {
    assert.ok(!cols.includes('data_url'), `attachment select must not include data_url, got: ${cols}`);
    assert.ok(!cols.includes('*'), `attachment select must be explicit, got: ${cols}`);
    assert.ok(cols.includes('transaction_id'), 'metadata still needs the transaction id');
  });
});
