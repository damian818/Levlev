import { getSupabaseClient } from '../lib/supabase';
import type { SupabaseClient } from '@supabase/supabase-js';
import { Transaction, CategoryItem, AccountItem, BudgetGoal, CreditCardClosingRule, AccountCustomBalance, SharedMember, RecurringRule, DebtItem, DebtPayoffStrategy, TabCustomizationItem, InstallmentPlan, TransactionAttachment } from '../types';
import { enqueueMutation, isNetworkOnline, QueuedMutation } from './syncQueue';
import { toStoredLinks, mergeStoredLinks, applyStoredLink, StoredLinkMap } from '../utils/transactionLinks';
import { unionTombstones, filterActiveTransactions, isTombstoned } from './tombstones';

const DELETED_TX_KEY = 'finance_app_deleted_tx_ids';

export function getDeletedTxIds(): Set<string> {
  try {
    const saved = localStorage.getItem(DELETED_TX_KEY);
    if (saved) {
      const arr = JSON.parse(saved);
      if (Array.isArray(arr)) return new Set(arr);
    }
  } catch (e) {}
  return new Set();
}

export function addDeletedTxIds(ids: string[]) {
  try {
    const current = getDeletedTxIds();
    ids.forEach(id => {
      if (id) {
        current.add(id);
        // Also strip user_id prefix if present, or add with prefix
        const cleanId = id.includes('_') ? id.split('_').slice(1).join('_') : id;
        current.add(cleanId);
      }
    });
    // Keep bounded to last 2000 tombstones to prevent storage bloat
    const arr = Array.from(current).slice(-2000);
    localStorage.setItem(DELETED_TX_KEY, JSON.stringify(arr));
  } catch (e) {}
}

export function mergeDeletedTxIds(remoteIds?: string[]): Set<string> {
  try {
    const current = getDeletedTxIds();
    if (Array.isArray(remoteIds)) {
      remoteIds.forEach(id => {
        if (id) {
          current.add(id);
          const cleanId = id.includes('_') ? id.split('_').slice(1).join('_') : id;
          current.add(cleanId);
        }
      });
    }
    const arr = Array.from(current).slice(-2000);
    localStorage.setItem(DELETED_TX_KEY, JSON.stringify(arr));
    return new Set(arr);
  } catch (e) {
    return getDeletedTxIds();
  }
}

/**
 * Read the server-side tombstone table (present once
 * supabase/migrations/20261101_deletion_invariant.sql is applied). RLS scopes
 * the rows to the caller's own + shared-workspace tombstones, which matches
 * the global-by-id reject trigger. Missing table (pre-migration DB) is not an
 * error: returns [].
 */
async function fetchServerTombstoneIds(client: SupabaseClient): Promise<string[]> {
  try {
    const res = await client.from('deleted_transactions').select('id').limit(2000);
    if (res.error || !Array.isArray(res.data)) return [];
    return res.data.map((r: any) => r?.id).filter((id: any) => typeof id === 'string' && id.length > 0);
  } catch {
    return [];
  }
}

export function removeDeletedTxIds(ids: string[]) {
  try {
    const current = getDeletedTxIds();
    ids.forEach(id => {
      current.delete(id);
      const cleanId = id.includes('_') ? id.split('_').slice(1).join('_') : id;
      current.delete(cleanId);
    });
    localStorage.setItem(DELETED_TX_KEY, JSON.stringify(Array.from(current)));
  } catch (e) {}
}

export interface SupabaseUserData {
  transactions: Transaction[];
  categories: CategoryItem[];
  accounts: AccountItem[];
  budgets: BudgetGoal[];
  recurringRules?: RecurringRule[];
  nonRecurringKeys?: string[];
  installmentPlans?: InstallmentPlan[];
  settings?: {
    ccRulesMap?: Record<string, CreditCardClosingRule>;
    ccMap?: Record<string, boolean>;
    ccPeriodStatuses?: Record<string, 'PAID' | 'OPEN'>;
    ccClosingDateOverrides?: Record<string, Record<string, string>>;
    customBalances?: Record<string, AccountCustomBalance>;
    accountConfigs?: Record<string, { order?: number; isHiddenFromNewTx?: boolean; icon?: any }>;
    accountsList?: AccountItem[];
    categoryConfigs?: Record<string, { isHiddenFromNewTx?: boolean; color?: string; type?: string }>;
    categoriesList?: CategoryItem[];
    hiddenCategoryIds?: string[];
    recurringRules?: RecurringRule[];
    nonRecurringKeys?: string[];
    installmentPlans?: InstallmentPlan[];
    txPlanIds?: Record<string, string>;
    txLinks?: StoredLinkMap;
    txAttachments?: Record<string, any[]>;
    onboardingCompleted?: boolean;
    localCurrency?: string;
    displayCurrency?: string;
    enabledCurrencies?: string[];
    workspaceSharing?: {
      isShared?: boolean;
      members?: SharedMember[];
    };
    recurringThresholds?: Record<string, number>;
    globalRecurringThreshold?: number;
    recurringMinDeviation?: number;
    debts?: DebtItem[];
    debtStrategy?: DebtPayoffStrategy;
    debtExtraPayment?: number;
    dismissedRecurring?: string[];
    tabSettings?: TabCustomizationItem[];
    reportSettings?: string[];
    deletedTxIds?: string[];
  };
}

export async function fetchUserDataFromSupabase(): Promise<SupabaseUserData | null> {
  const client = getSupabaseClient();
  if (!client) return null;
  return fetchUserDataWithClient(client);
}

// ---------------------------------------------------------------------------
// Sync fingerprint (egress control, Supabase free plan)
//
// The full pull in fetchUserDataWithClient downloads every row of every table
// (several MB) and the app syncs every 45s per visible tab plus on every
// window focus, which alone exceeds the free plan's monthly egress quota.
// Every write path in this module also upserts user_settings with a fresh
// updated_at, so (updated_at, row counts) is a cheap "did the cloud change?"
// signal (~1 KB) that lets callers skip the full pull when nothing changed.
// All devices share one auth user, so one device's saves bump the same
// user_settings row the other devices fingerprint.
// ---------------------------------------------------------------------------

export const SYNC_FINGERPRINT_KEY = 'finance_app_sync_fingerprint';

// ---------------------------------------------------------------------------
// Repeat-pull detection: another device's save bumps the sync fingerprint, so
// this device pulls - but when the pulled payload is byte-identical to the
// previous pull there is nothing new to merge. Applying it anyway rebuilds
// every state array/object, which wakes the 1s-debounced autosave, saves back,
// bumps user_settings.updated_at and triggers yet another pull (the
// pull -> autosave -> bump -> pull loop). The caller stringifies the fetched
// payload once and skips the whole merge when the key repeats.
// ---------------------------------------------------------------------------

let lastPulledPayloadKey: string | null = null;

/** True when this exact payload key was already applied by the last pull. */
export function isRepeatPulledPayload(payloadKey: string | null): boolean {
  return payloadKey !== null && payloadKey === lastPulledPayloadKey;
}

/** Record the payload key that the current pull is about to apply. */
export function rememberPulledPayloadKey(payloadKey: string | null): void {
  lastPulledPayloadKey = payloadKey;
}

/** Test hook: clears the remembered payload key. */
export function resetPulledPayloadKeyForTests(): void {
  lastPulledPayloadKey = null;
}

/**
 * Bump user_settings.updated_at so other devices' sync fingerprint notices a
 * change even on write paths that don't otherwise write the settings row
 * (e.g. category/account deletes, or a saveAll whose settings pre-read
 * failed). A column-scoped UPDATE, never an upsert: an upsert with partial
 * fields would replace the row and wipe the settings document.
 */
async function touchSettingsUpdatedAt(client: SupabaseClient, userId: string): Promise<void> {
  try {
    const { error } = await client
      .from('user_settings')
      .update({ updated_at: new Date().toISOString() })
      .eq('user_id', userId);
    if (error) console.warn('touchSettingsUpdatedAt note:', error.message);
  } catch (e) {
    console.warn('touchSettingsUpdatedAt failed:', e);
  }
}

export async function fetchSyncFingerprint(): Promise<string | null> {
  const client = getSupabaseClient();
  if (!client) return null;
  return fetchSyncFingerprintWithClient(client);
}

/**
 * Cheap change signal: `user_settings.updated_at` (bumped by every write path)
 * plus the max id of each append-only table.
 *
 * The previous version counted rows with `count: 'exact'` on transactions. On
 * production that probe measured ~9.2 s for 4.3k rows, so the first sync of a
 * session took 15-60 s. A row created inside that window was not saved until
 * the pull finished (the autosave is gated on hasInitialSynced), which is how a
 * row can be typed, seen on screen and never reach the cloud. Max-id lookups
 * and the settings timestamp are index scans and cost milliseconds.
 */
export function buildSyncFingerprint(parts: {
  updatedAt?: string | null;
  maxTxId?: string | null;
  maxTombstoneId?: string | null;
  settingsError?: boolean;
  txError?: boolean;
  tombstoneError?: boolean;
}): string {
  const updatedAt = parts.settingsError ? 'settings-error' : (parts.updatedAt ?? 'no-settings-row');
  const maxTx = parts.txError ? 'tx-error' : (parts.maxTxId ?? 'none');
  const maxDel = parts.tombstoneError ? 'del-error' : (parts.maxTombstoneId ?? 'none');
  return `${updatedAt}|tx:${maxTx}|del:${maxDel}`;
}

export interface FingerprintParts {
  updatedAt?: string | null;
  maxTxId?: string | null;
  maxTombstoneId?: string | null;
  settingsError?: boolean;
  txError?: boolean;
  tombstoneError?: boolean;
}

/** The three probes behind the change signal. Shared by the pull gate and by
 * the post-save fingerprint store so both read the same thing. */
export async function readFingerprintParts(
  client: NonNullable<ReturnType<typeof getSupabaseClient>>,
  userId: string,
): Promise<FingerprintParts | null> {
  try {
    const [setRes, txRes, delRes] = await Promise.all([
      client.from('user_settings').select('updated_at').eq('user_id', userId).maybeSingle(),
      client.from('transactions').select('id').order('id', { ascending: false }).limit(1),
      client.from('deleted_transactions').select('id').order('id', { ascending: false }).limit(1),
    ]);

    // If every probe failed we cannot know the cloud state: let the caller fall
    // back to a full pull instead of trusting a fingerprint built from nothing.
    if (setRes.error && txRes.error && delRes.error) return null;

    // A failing probe contributes a constant, so it degrades (stops detecting
    // that table's changes) without ever producing false "changed" signals.
    const txRow: any = Array.isArray(txRes.data) ? txRes.data[0] : null;
    const delRow: any = Array.isArray(delRes.data) ? delRes.data[0] : null;
    return {
      updatedAt: (setRes.data as any)?.updated_at ?? null,
      maxTxId: txRow?.id ? String(txRow.id) : null,
      maxTombstoneId: delRow?.id ? String(delRow.id) : null,
      settingsError: !!setRes.error,
      txError: !!txRes.error,
      tombstoneError: !!delRes.error,
    };
  } catch {
    return null;
  }
}

/** Same as fetchSyncFingerprint with an injectable client (used by isolated tests). */
export async function fetchSyncFingerprintWithClient(client: NonNullable<ReturnType<typeof getSupabaseClient>>): Promise<string | null> {
  const { data: { session } } = await client.auth.getSession();
  if (!session?.user) return null;
  const parts = await readFingerprintParts(client, session.user.id);
  if (!parts) return null;
  return buildSyncFingerprint(parts);
}

/**
 * Egress (Supabase free plan): our own save changes the cloud fingerprint
 * because of us, so every open tab pulls the whole dataset back (~7 MB) on its
 * next 45s tick. Storing the fresh fingerprint here makes that tick skip the
 * pull that our own write caused.
 *
 * Safety: the fingerprint is stored only when the newest transaction and
 * tombstone rows are ones we just uploaded. If a newer id appears, another
 * device wrote while we were saving, the pull has to run, and nothing from the
 * other device gets skipped.
 */
export async function rememberFingerprintAfterOwnWrite(
  client: NonNullable<ReturnType<typeof getSupabaseClient>>,
  userId: string,
  knownTxIds: Set<string>,
  knownTombstoneIds: Set<string>,
): Promise<boolean> {
  if (typeof localStorage === 'undefined') return false;
  const parts = await readFingerprintParts(client, userId);
  if (!parts) return false;
  const isKnown = (id: string | null | undefined, known: Set<string>): boolean => {
    if (!id) return true;
    const clean = id.includes('_') ? id.split('_').slice(1).join('_') : id;
    return known.has(id) || known.has(clean);
  };
  if (!isKnown(parts.maxTxId, knownTxIds)) return false;
  if (!isKnown(parts.maxTombstoneId, knownTombstoneIds)) return false;
  try {
    localStorage.setItem(SYNC_FINGERPRINT_KEY, buildSyncFingerprint(parts));
    return true;
  } catch {
    return false;
  }
}

/**
 * Columns the pull needs from `transactions`.
 *
 * `attachments` is deliberately left out: it is a JSON copy of every receipt
 * image (base64) that the table carries next to the dedicated
 * transaction_attachments rows. On production it measured ~0.7 MB per 1000
 * rows, over half of the whole pull. The attachments modal fetches the image
 * bytes when it opens.
 *
 * Every column here must exist in the table: PostgREST answers 400 for an
 * unknown column and the whole pull fails. `plan_id` does not exist on
 * production (the row mapper reads it defensively and gets undefined).
 */
const TX_PULL_COLUMNS = [
  'id',
  'user_id',
  'date',
  'title',
  'amount',
  'currency',
  'category',
  'account',
  'type',
  'to_account',
  'installments',
  'installment_number',
  'total_installments',
  'statement_close_date',
  'transfer_amount',
  'transfer_currency',
  'receive_amount',
  'receive_currency',
  'notes',
].join(',');

/**
 * Fetch one attachment's image bytes on demand, for the attachments modal.
 * Tries the dedicated table first and falls back to the transaction row's own
 * `attachments` column, which is where older receipts live.
 */
export async function fetchAttachmentDataUrlFromSupabase(
  txId: string,
  attachmentId: string,
): Promise<string | null> {
  const client = getSupabaseClient();
  if (!client || !attachmentId) return null;
  try {
    const { data: { session } } = await client.auth.getSession();
    if (!session?.user) return null;
    const userId = session.user.id;
    const clean = txId.includes('_') ? txId.split('_').slice(1).join('_') : txId;
    const idCandidates = Array.from(new Set([txId, clean, `${userId}_${clean}`]));

    const { data: attRow } = await client
      .from('transaction_attachments')
      .select('data_url')
      .eq('id', attachmentId)
      .maybeSingle();
    const fromTable = (attRow as any)?.data_url;
    if (typeof fromTable === 'string' && fromTable) return fromTable;

    const { data: txRow } = await client
      .from('transactions')
      .select('attachments')
      .in('id', idCandidates)
      .limit(1)
      .maybeSingle();
    const list = (txRow as any)?.attachments;
    if (Array.isArray(list)) {
      const hit = list.find((a: any) => a && a.id === attachmentId);
      if (hit && typeof hit.dataUrl === 'string' && hit.dataUrl) return hit.dataUrl;
    }
    return null;
  } catch {
    return null;
  }
}

/** Same as fetchUserDataFromSupabase with an injectable client (used by isolated round-trip tests). */
export async function fetchUserDataWithClient(client: NonNullable<ReturnType<typeof getSupabaseClient>>): Promise<SupabaseUserData | null> {
  const { data: { session } } = await client.auth.getSession();
  if (!session?.user) return null;

  const userId = session.user.id;

  try {
    const [catRes, accRes, budRes, setRes] = await Promise.all([
      client.from('categories').select('*'),
      client.from('accounts').select('*'),
      client.from('budgets').select('*'),
      client.from('user_settings').select('*').eq('user_id', session.user.id).maybeSingle(),
    ]);

    if (catRes.error) console.warn('Supabase fetch categories error:', catRes.error);
    if (accRes.error) console.warn('Supabase fetch accounts error:', accRes.error);
    if (budRes.error) console.warn('Supabase fetch budgets error:', budRes.error);

    const dbAttachmentsByTxId: Record<string, TransactionAttachment[]> = {};
    try {
      // Metadata only: `data_url` is the base64 image itself (~0.9 MB today) and
      // the modal fetches it when it opens, so the pull stays small.
      const attRes = await client
        .from('transaction_attachments')
        .select('id,transaction_id,name,size,original_size,type,created_at');
      if (attRes && attRes.data && Array.isArray(attRes.data)) {
        attRes.data.forEach((row: any) => {
          const txId = row.transaction_id;
          if (txId) {
            if (!dbAttachmentsByTxId[txId]) dbAttachmentsByTxId[txId] = [];
            dbAttachmentsByTxId[txId].push({
              id: row.id,
              name: row.name,
              size: row.size,
              originalSize: row.original_size,
              type: row.type,
              dataUrl: undefined,
              uploadedAt: row.created_at,
            });
          }
        });
      }
    } catch (attErr) {
      // Table may not exist yet, fallback to user_settings and row.attachments
    }

    let userSettings: SupabaseUserData['settings'] = undefined;
    if (setRes && setRes.data && setRes.data.settings) {
      try {
        userSettings = typeof setRes.data.settings === 'string'
          ? JSON.parse(setRes.data.settings)
          : setRes.data.settings;
      } catch (e) {
        console.warn('Error parsing user_settings from Supabase:', e);
      }
    }

    const ccRulesMap = userSettings?.ccRulesMap || {};
    const ccMap = userSettings?.ccMap || {};
    const accountConfigs = userSettings?.accountConfigs || {};
    const categoryConfigs = userSettings?.categoryConfigs || {};
    const hiddenCategoryIds: string[] = Array.isArray(userSettings?.hiddenCategoryIds) ? userSettings.hiddenCategoryIds : [];

    // Robust pagination: fetch all transactions from Supabase without limits
    const rawTxRowsMap = new Map<string, any>();
    const pageSize = 1000;
    
    // Helper function with retries and exponential backoff
    const fetchTxPage = async (from: number, to: number, maxRetries = 3): Promise<{ data: any[] | null; count: number | null; error: any }> => {
      let lastErr: any = null;
      for (let attempt = 1; attempt <= maxRetries; attempt++) {
        try {
          const res = await client
            .from('transactions')
            .select(TX_PULL_COLUMNS, { count: 'exact' })
            .order('date', { ascending: false })
            .order('id', { ascending: false })
            .range(from, to);

          if (!res.error && res.data) {
            return { data: res.data, count: res.count ?? null, error: null };
          }
          lastErr = res.error;
        } catch (err) {
          lastErr = err;
        }
        if (attempt < maxRetries) {
          await new Promise(r => setTimeout(r, attempt * 350));
        }
      }
      return { data: null, count: null, error: lastErr };
    };

    // 1. Fetch initial page and exact total count
    const firstPage = await fetchTxPage(0, pageSize - 1);
    if (firstPage.error) {
      console.warn('Supabase fetch transactions first page error:', firstPage.error);
    }
    if (firstPage.data && firstPage.data.length > 0) {
      firstPage.data.forEach(row => {
        const rowId = row.id || `tx_gen_${Math.random().toString(36).substring(2)}`;
        rawTxRowsMap.set(rowId, row);
      });
    }

    const totalTxCount = firstPage.count;
    if (typeof totalTxCount === 'number' && totalTxCount > pageSize) {
      const totalPages = Math.ceil(totalTxCount / pageSize);
      for (let page = 1; page < totalPages; page++) {
        const from = page * pageSize;
        const to = Math.min(from + pageSize - 1, totalTxCount - 1);
        
        let pageRes = await fetchTxPage(from, to);
        if (pageRes.data && pageRes.data.length > 0) {
          pageRes.data.forEach(row => {
            const rowId = row.id || `tx_gen_${Math.random().toString(36).substring(2)}`;
            rawTxRowsMap.set(rowId, row);
          });
        } else {
          // If 1000-chunk failed or timed out, attempt smaller 250-row sub-slices
          console.warn(`[SupabaseSync] Retrying page ${page} (${from}-${to}) with smaller sub-chunks...`);
          const subChunkSize = 250;
          for (let subFrom = from; subFrom <= to; subFrom += subChunkSize) {
            const subTo = Math.min(subFrom + subChunkSize - 1, to);
            const subRes = await fetchTxPage(subFrom, subTo, 4);
            if (subRes.data && subRes.data.length > 0) {
              subRes.data.forEach(row => {
                const rowId = row.id || `tx_gen_${Math.random().toString(36).substring(2)}`;
                rawTxRowsMap.set(rowId, row);
              });
            }
          }
        }
      }
    } else if (firstPage.data && firstPage.data.length === pageSize) {
      // Fallback pagination if count was not returned
      let page = 1;
      let keepGoing = true;
      while (keepGoing && page < 200) { // Safety ceiling of 200,000 transactions
        const from = page * pageSize;
        const to = from + pageSize - 1;
        const res = await fetchTxPage(from, to);
        if (res.data && res.data.length > 0) {
          res.data.forEach(row => {
            const rowId = row.id || `tx_gen_${Math.random().toString(36).substring(2)}`;
            rawTxRowsMap.set(rowId, row);
          });
          if (res.data.length < pageSize) {
            keepGoing = false;
          } else {
            page++;
          }
        } else {
          keepGoing = false;
        }
      }
    }

    const rawTxRows: any[] = Array.from(rawTxRowsMap.values());

    // Settings-document tombstones plus the append-only server table, so a
    // delete recorded by the delete_transactions RPC on another device is
    // honoured even before that device rewrites the settings document.
    const serverTombstones = await fetchServerTombstoneIds(client);
    const deletedIds = mergeDeletedTxIds([
      ...(Array.isArray(userSettings?.deletedTxIds) ? userSettings!.deletedTxIds! : []),
      ...serverTombstones,
    ]);
    const transactions: Transaction[] = rawTxRows
      .filter((row: any) => {
        const rowId = row.id || '';
        const cleanId = rowId.includes('_') ? rowId.split('_').slice(1).join('_') : rowId;
        return !deletedIds.has(rowId) && !deletedIds.has(cleanId);
      })
      .map((row: any) => {
        const rowId = row.id || '';
        const cleanId = rowId.includes('_') ? rowId.split('_').slice(1).join('_') : rowId;
        const tAccount = row.user_id !== userId ? `${row.account || 'Main'} (Shared)` : (row.account || 'Main');
        const tToAccount = row.to_account ? (row.user_id !== userId ? `${row.to_account} (Shared)` : row.to_account) : undefined;
        
        let finalInstallments = row.installments ? String(row.installments) : undefined;
        if (row.installment_number && row.total_installments) {
          finalInstallments = `${row.installment_number}/${row.total_installments}`;
        }
        
        let resolvedType: 'EXPENSE' | 'INCOME' | 'TRANSFER' | 'CC_PAYMENT' = (row.type as any) || 'EXPENSE';
        let rawNotes: string | undefined = row.notes || undefined;
        
        // Recover CC_PAYMENT from legacy or fallback database representations
        if (row.type === 'CC_PAYMENT') {
          resolvedType = 'CC_PAYMENT';
        } else if (row.type === 'TRANSFER' && rawNotes && rawNotes.includes('[CC_PAYMENT]')) {
          resolvedType = 'CC_PAYMENT';
          rawNotes = rawNotes.replace('[CC_PAYMENT]', '').trim() || undefined;
        } else if (row.type === 'TRANSFER' && row.category === 'Tarjetas de Crédito' && row.to_account) {
          resolvedType = 'CC_PAYMENT';
        }

        return {
          id: row.id || `tx-${Math.random().toString(36).substring(2)}`,
          ownerId: row.user_id,
          date: row.date || new Date().toISOString().substring(0, 10),
          title: row.title || 'Untitled',
          amount: Number(row.amount) || 0,
          currency: row.currency || 'ARS',
          category: row.category || 'General',
          account: tAccount,
          type: resolvedType,
          toAccount: tToAccount,
          installments: finalInstallments,
          installmentNumber: row.installment_number ? Number(row.installment_number) : undefined,
          totalInstallments: row.total_installments ? Number(row.total_installments) : undefined,
          statementCloseDate: row.statement_close_date || undefined,
          transferAmount: row.transfer_amount !== undefined && row.transfer_amount !== null ? Number(row.transfer_amount) : (resolvedType === 'TRANSFER' || resolvedType === 'CC_PAYMENT' ? Number(row.amount) : undefined),
          transferCurrency: row.transfer_currency || (resolvedType === 'TRANSFER' || resolvedType === 'CC_PAYMENT' ? row.currency : undefined),
          receiveAmount: row.receive_amount !== undefined && row.receive_amount !== null ? Number(row.receive_amount) : undefined,
          receiveCurrency: row.receive_currency || undefined,
          description: rawNotes,
          planId: row.plan_id || (userSettings?.txPlanIds ? (userSettings.txPlanIds[row.id] || userSettings.txPlanIds[cleanId]) : undefined),
          ...applyStoredLink(row.id, userSettings?.txLinks, cleanId),
          installmentPlanId: row.plan_id || (userSettings?.txPlanIds ? (userSettings.txPlanIds[row.id] || userSettings.txPlanIds[cleanId]) : undefined),
          attachments: (row.attachments && Array.isArray(row.attachments) && row.attachments.length > 0)
            ? row.attachments
            : (dbAttachmentsByTxId[row.id] && dbAttachmentsByTxId[row.id].length > 0)
            ? dbAttachmentsByTxId[row.id]
            : (dbAttachmentsByTxId[cleanId] && dbAttachmentsByTxId[cleanId].length > 0)
            ? dbAttachmentsByTxId[cleanId]
            : (userSettings?.txAttachments ? (userSettings.txAttachments[row.id] || userSettings.txAttachments[cleanId] || userSettings.txAttachments[`${userId}_${cleanId}`]) : undefined)
            || [],
        };
      });

    const categories: CategoryItem[] = (catRes.data || []).map((row: any) => {
      const config = categoryConfigs[row.name] ||
                     categoryConfigs[row.name.toLowerCase()] ||
                     {};

      let isHidden: boolean | undefined = undefined;
      if (hiddenCategoryIds.includes(row.id) || hiddenCategoryIds.includes(row.name)) {
        isHidden = true;
      } else if (row.is_hidden_from_new_tx !== undefined && row.is_hidden_from_new_tx !== null) {
        isHidden = !!row.is_hidden_from_new_tx;
      } else if (row.is_hidden !== undefined && row.is_hidden !== null) {
        isHidden = !!row.is_hidden;
      } else if (config.isHiddenFromNewTx !== undefined) {
        isHidden = !!config.isHiddenFromNewTx;
      }

      return {
        id: row.id || `cat-${Math.random().toString(36).substring(2)}`,
        ownerId: row.user_id,
        name: row.name || 'Category',
        type: row.type || 'BOTH',
        description: row.color || '#64748b',
        isHiddenFromNewTx: isHidden,
      };
    });

    // Merge high-fidelity categoriesList from user_settings if present
    const existingCategoryNames = new Set(categories.map(c => c.name.toLowerCase()));
    if (Array.isArray(userSettings?.categoriesList) && userSettings.categoriesList.length > 0) {
      userSettings.categoriesList.forEach((savedCat) => {
        const lowerName = (savedCat.name || '').toLowerCase();
        const found = categories.find(c => c.name.toLowerCase() === lowerName);
        const isHiddenInArray = hiddenCategoryIds.includes(savedCat.id) || hiddenCategoryIds.includes(savedCat.name);
        if (found) {
          if (isHiddenInArray) {
            found.isHiddenFromNewTx = true;
          } else if (savedCat.isHiddenFromNewTx !== undefined) {
            found.isHiddenFromNewTx = savedCat.isHiddenFromNewTx;
          }
          if (savedCat.type) found.type = savedCat.type;
          if (savedCat.description && (!found.description || found.description === '#64748b')) {
            found.description = savedCat.description;
          }
        } else if (savedCat.name) {
          categories.push({
            ...savedCat,
            isHiddenFromNewTx: isHiddenInArray ? true : savedCat.isHiddenFromNewTx,
          });
          existingCategoryNames.add(lowerName);
        }
      });
    }

    // Also include categories that might only exist in categoryConfigs
    Object.entries(categoryConfigs).forEach(([name, config]) => {
      const lowerName = name.toLowerCase();
      if (!existingCategoryNames.has(lowerName)) {
        const isHiddenInArray = hiddenCategoryIds.includes(name);
        categories.push({
          id: `cat-cfg-${Math.random().toString(36).substring(2)}`,
          ownerId: userId,
          name: name,
          type: (config.type as any) || 'EXPENSE',
          description: config.color || '#64748b',
          isHiddenFromNewTx: isHiddenInArray || !!config.isHiddenFromNewTx,
        });
        existingCategoryNames.add(lowerName);
      }
    });

    const accounts: AccountItem[] = (accRes.data || []).map((row: any) => {
      let closingRule: CreditCardClosingRule | undefined = undefined;
      if (row.closing_rule) {
        try {
          closingRule = typeof row.closing_rule === 'string' ? JSON.parse(row.closing_rule) : row.closing_rule;
        } catch (e) {
          console.warn('Error parsing closing_rule on account row:', e);
        }
      }
      if (!closingRule && ccRulesMap[row.name]) {
        closingRule = ccRulesMap[row.name];
      }

      let accType = row.type || 'CHECKING';
      if (ccMap[row.name] !== undefined) {
        if (ccMap[row.name] === true) {
          accType = 'CREDIT_CARD';
        } else if (ccMap[row.name] === false && accType === 'CREDIT_CARD') {
          accType = 'CHECKING';
        }
      }

      const config = accountConfigs[row.name] || 
                     accountConfigs[row.name.replace(' (Shared)', '')] || 
                     accountConfigs[row.name.toLowerCase()] ||
                     accountConfigs[row.name.replace(' (Shared)', '').toLowerCase()] ||
                     {};

      return {
        id: row.id || `acc-${Math.random().toString(36).substring(2)}`,
        ownerId: row.user_id,
        name: row.user_id !== userId ? `${row.name || 'Account'} (Shared)` : (row.name || 'Account'),
        type: accType,
        currency: row.currency || 'ARS',
        initialBalance: (row.initial_balance !== undefined && row.initial_balance !== null) ? Number(row.initial_balance) : 0,
        isShared: row.is_shared || false,
        sharedMembers: Array.isArray(row.shared_members) ? row.shared_members : [],
        closingRule,
        order: typeof config.order === 'number' ? config.order : undefined,
        isHiddenFromNewTx: !!config.isHiddenFromNewTx,
        icon: config.icon,
      };
    });

    // Also include accounts that might only exist in accountConfigs or accountsList
    const existingAccountNames = new Set(accounts.map(a => a.name.toLowerCase()));
    const existingCleanNames = new Set(accounts.map(a => a.name.replace(' (Shared)', '').toLowerCase()));

    // 1. Merge high-fidelity accountsList from user_settings if present
    if (Array.isArray(userSettings?.accountsList) && userSettings.accountsList.length > 0) {
      userSettings.accountsList.forEach((savedAcc, idx) => {
        const lowerName = savedAcc.name.toLowerCase();
        const found = accounts.find(a => a.name.toLowerCase() === lowerName || a.name.replace(' (Shared)', '').toLowerCase() === lowerName);
        if (found) {
          found.order = savedAcc.order !== undefined ? savedAcc.order : idx;
          if (savedAcc.isHiddenFromNewTx !== undefined) found.isHiddenFromNewTx = savedAcc.isHiddenFromNewTx;
          if (savedAcc.icon) found.icon = savedAcc.icon;
          if (savedAcc.type) found.type = savedAcc.type;
          if (savedAcc.closingRule) found.closingRule = savedAcc.closingRule;
          if (savedAcc.initialBalance !== undefined && found.initialBalance === 0) found.initialBalance = savedAcc.initialBalance;
        } else {
          accounts.push({
            ...savedAcc,
            order: savedAcc.order !== undefined ? savedAcc.order : idx,
          });
          existingAccountNames.add(lowerName);
        }
      });
    }

    // 2. Also include accounts that might only exist in accountConfigs (e.g. auto-detected from transactions)
    Object.entries(accountConfigs).forEach(([name, config]) => {
      const lowerName = name.toLowerCase();
      if (!existingAccountNames.has(lowerName) && !existingCleanNames.has(lowerName)) {
        accounts.push({
          id: `acc-cfg-${Math.random().toString(36).substring(2)}`,
          ownerId: userId,
          name: name,
          type: 'CHECKING',
          currency: 'ARS',
          initialBalance: 0,
          order: typeof config.order === 'number' ? config.order : undefined,
          isHiddenFromNewTx: !!config.isHiddenFromNewTx,
          icon: config.icon,
        });
      }
    });

    // Sort accounts by order if available
    accounts.sort((a, b) => (a.order ?? 999) - (b.order ?? 999));

    const budgets: BudgetGoal[] = (budRes.data || []).map((row: any) => ({
      ownerId: row.user_id,
      category: row.category || 'General',
      monthlyLimitARS: Number(row.monthly_limit) || 0,
    }));

    const recurringRules: RecurringRule[] = Array.isArray(userSettings?.recurringRules) ? userSettings.recurringRules : [];
    const nonRecurringKeys: string[] = Array.isArray(userSettings?.nonRecurringKeys) ? userSettings.nonRecurringKeys : [];
    const installmentPlans: InstallmentPlan[] = Array.isArray(userSettings?.installmentPlans) ? userSettings.installmentPlans : [];

    return {
      transactions,
      categories,
      accounts,
      budgets,
      recurringRules,
      nonRecurringKeys,
      installmentPlans,
      settings: {
        ...(userSettings || {}),
        deletedTxIds: Array.from(deletedIds),
      },
    };
  } catch (err) {
    console.error('Error fetching data from Supabase:', err);
    return null;
  }
}

export async function saveAllUserDataToSupabase(
  data: SupabaseUserData,
  options?: { skipEnqueue?: boolean }
): Promise<boolean> {
  if (!isNetworkOnline()) {
    if (!options?.skipEnqueue) {
      enqueueMutation('SAVE_ALL', data);
      console.log('[SupabaseSync] Offline: Queued SAVE_ALL mutation.');
    }
    return true;
  }

  const client = getSupabaseClient();
  if (!client) return false;

  const { data: { session } } = await client.auth.getSession();
  if (!session?.user) return false;

  return saveAllUserDataWithClient(client, session.user.id, data, options);
}

/**
 * Full save flow with an injected Supabase client and a resolved user id.
 * Exported so tests can run the real orchestration against a mock client;
 * production callers should use saveAllUserDataToSupabase.
 */
/**
 * Links are written inside the shared settings document, which saveAll replaces as a whole
 * (read-merge-write, NOT atomic). Two devices saving at the same moment can drop each other's
 * link entries. Mitigation, in order:
 *  1. Fresh re-read of the cloud links right before the write (see saveAll), then
 *  2. verify-and-repair: re-read the document after our write and, if our link entries
 *     are missing or older there, write back ONLY txLinks on top of the fresh document (so other keys
 *     written by other devices are preserved). Narrows the window to a read-write gap; it does not
 *     close it. The only atomic fix is server-side (docs/proposals/tx-links-merge-trigger.proposal.sql, NOT applied). A repair write racing with another save can still lose a link until the next save,
 *     because every device re-sends its own links on each save.
 */
export async function reconcileTxLinksAfterWrite(client: any, userId: string, links: StoredLinkMap, tombstones: Set<string>, maxAttempts = 3): Promise<'ok' | 'repaired' | 'gave-up' | 'skipped'> {
  let repaired = false;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      const res = await client.from('user_settings').select('settings').eq('user_id', userId).maybeSingle();
      if (res.error) return 'skipped';
      const raw = res.data?.settings;
      const fresh = typeof raw === 'string' ? JSON.parse(raw) : (raw || {});
      const merged = mergeStoredLinks(links, fresh.txLinks, id => isTombstoned(id, tombstones));
      const same = JSON.stringify(Object.keys(merged).sort().map(k => [k, merged[k]])) ===
        JSON.stringify(Object.keys(fresh.txLinks || {}).sort().map(k => [k, (fresh.txLinks || {})[k]]));
      if (same) return repaired ? 'repaired' : 'ok';
      const { error } = await client.from('user_settings').upsert({
        id: `${userId}_settings`, user_id: userId, settings: { ...fresh, txLinks: merged }, updated_at: new Date().toISOString(),
      }, { onConflict: 'id' });
      if (error) return 'skipped';
      repaired = true;
    } catch { return 'skipped'; }
  }
  return 'gave-up';
}

function resolveSyncId(itemId: string | undefined | null, currentUserId: string, ownerHint?: string) {
  if (!itemId) {
    const owner = ownerHint || currentUserId;
    return { id: `${owner}_${Math.random().toString(36).substring(2)}`, userId: owner };
  }
  if (itemId.includes('_')) {
    const parts = itemId.split('_');
    if (parts[0].length === 36) {
      // Looks like a valid UUID prefix
      return { id: itemId, userId: parts[0] };
    }
  }
  const owner = ownerHint || currentUserId;
  return { id: `${owner}_${itemId}`, userId: owner };
}

/** Map an app transaction to its Supabase row (shared by saveAll and the delta upsert). */
function mapTransactionRow(
  t: Transaction,
  userId: string,
  accountOwnerMap: Record<string, string>,
  firstForeignOwner?: string
) {
  const ownerHint = (t.account ? accountOwnerMap[t.account] : undefined) || firstForeignOwner;
  const { id: rowId, userId: targetUserId } = resolveSyncId(t.id, userId, ownerHint);
  
  let safeInstallmentNum: number | null = t.installmentNumber || null;
  let safeTotalInstallments: number | null = t.totalInstallments || null;
  let safeInstallments: number | null = null;

  if (typeof t.installments === 'string' && t.installments.includes('/')) {
    const parts = t.installments.split('/');
    if (safeInstallmentNum === null) {
      const n = parseInt(parts[0], 10);
      if (!isNaN(n)) safeInstallmentNum = n;
    }
    if (safeTotalInstallments === null) {
      const total = parseInt(parts[1], 10);
      if (!isNaN(total)) safeTotalInstallments = total;
    }
  } else if (typeof t.installments === 'string') {
     const num = parseInt(t.installments, 10);
     safeInstallments = !isNaN(num) ? num : null;
  } else if (typeof t.installments === 'number') {
     safeInstallments = t.installments;
  }
  
  // Use totalInstallments as the legacy "installments" column value for backwards compatibility
  const finalLegacyInstallments = safeTotalInstallments !== null ? safeTotalInstallments : safeInstallments;

  const rawAmount = (t.amount !== undefined && t.amount !== null && t.amount > 0) ? t.amount : ((t.transferAmount && t.transferAmount > 0) ? t.transferAmount : (t.amount || 0));
  const cleanAmount = Math.round(rawAmount * 100) / 100;
  const cleanAccount = t.account ? t.account.replace(' (Shared)', '') : 'Main';
  const cleanToAccount = t.toAccount ? t.toAccount.replace(' (Shared)', '') : null;

  return {
    id: rowId,
    user_id: targetUserId,
    date: t.date,
    title: t.title,
    amount: cleanAmount,
    currency: t.currency || 'ARS',
    category: t.category || 'General',
    account: cleanAccount,
    type: t.type,
    to_account: cleanToAccount,
    installments: finalLegacyInstallments,
    installment_number: safeInstallmentNum,
    total_installments: safeTotalInstallments,
    statement_close_date: t.statementCloseDate || null,
    transfer_amount: t.transferAmount !== undefined && t.transferAmount !== null ? Math.round(t.transferAmount * 100) / 100 : null,
    transfer_currency: t.transferCurrency || null,
    receive_amount: t.receiveAmount !== undefined && t.receiveAmount !== null ? Math.round(t.receiveAmount * 100) / 100 : null,
    receive_currency: t.receiveCurrency || null,
    notes: t.description || null,
  };
}

export async function saveAllUserDataWithClient(
  client: SupabaseClient,
  userId: string,
  data: SupabaseUserData,
  options?: { skipEnqueue?: boolean }
): Promise<boolean> {
  try {

    const accountOwnerMap: Record<string, string> = {};
    let firstForeignOwner: string | undefined = undefined;
    (data.accounts || []).forEach(a => {
      if (a.id && a.id.includes('_')) {
        const parts = a.id.split('_');
        if (parts[0].length === 36) {
          accountOwnerMap[a.name] = parts[0];
          if (parts[0] !== userId && !firstForeignOwner) {
            firstForeignOwner = parts[0];
          }
        }
      }
    });

    // 1. Transactions upsert or clear in batches of 500
    // Read cloud tombstones BEFORE writing anything: a session that saves with a
    // stale local list would otherwise re-upload rows another device deleted and
    // overwrite the cloud deletedTxIds with its older copy (resurrection bug).
    let remoteTombstones: string[] = [];
    let remoteSettingsRead = false;
    let remoteTxLinks: StoredLinkMap | undefined;
    try {
      const setRes = await client.from('user_settings').select('settings').eq('user_id', userId).maybeSingle();
      if (!setRes.error) {
        const rawSettings = setRes.data?.settings;
        const parsedSettings = typeof rawSettings === 'string' ? JSON.parse(rawSettings) : rawSettings;
        if (parsedSettings && Array.isArray(parsedSettings.deletedTxIds)) {
          remoteTombstones = parsedSettings.deletedTxIds;
        }
        if (parsedSettings && parsedSettings.txLinks && typeof parsedSettings.txLinks === 'object') {
          remoteTxLinks = parsedSettings.txLinks;
        }
        remoteSettingsRead = true;
      }
    } catch (readErr) {
      console.warn('user_settings read before save failed; will skip settings upload this round:', readErr);
    }
    // Server tombstone table is authoritative once the migration is applied;
    // union it with the settings-document tombstones (legacy source).
    const serverTableTombstones = await fetchServerTombstoneIds(client);
    if (serverTableTombstones.length > 0) {
      remoteTombstones = [...remoteTombstones, ...serverTableTombstones];
    }
    if (remoteTombstones.length > 0) mergeDeletedTxIds(remoteTombstones);
    const tombstoneUnion = unionTombstones(data.settings?.deletedTxIds, getDeletedTxIds(), remoteTombstones);
    const activeTransactions = filterActiveTransactions(data.transactions, tombstoneUnion);

    if (activeTransactions.length > 0) {
      const txRows = activeTransactions.map(t => mapTransactionRow(t, userId, accountOwnerMap, firstForeignOwner));

      const batchSize = 250;
      for (let i = 0; i < txRows.length; i += batchSize) {
        let batch = txRows.slice(i, i + batchSize);
        let success = false;
        let tombstoneRetryUsed = false;
        for (let attempt = 1; attempt <= 3 && !success; attempt++) {
          const { error: txErr } = await client.from('transactions').upsert(batch, { onConflict: 'id' });
          if (!txErr) {
            success = true;
          } else {
            // 0. Server-side tombstone rejection (post-migration DBs): the row
            // was deleted on another device and must never be written again.
            // Refresh tombstones, record them locally so the row drops out of
            // the local list too, drop the offenders and retry the batch once.
            if (txErr.message?.includes('is tombstoned') && !tombstoneRetryUsed) {
              tombstoneRetryUsed = true;
              const refreshed = await fetchServerTombstoneIds(client);
              if (refreshed.length > 0) {
                mergeDeletedTxIds(refreshed);
                const union = unionTombstones(tombstoneUnion, refreshed);
                batch = batch.filter(r => !isTombstoned(r.id, union));
                if (batch.length === 0) {
                  success = true;
                  continue;
                }
                attempt--; // retry this attempt with the filtered batch
                continue;
              }
            }
            // 1. Fallback for CC_PAYMENT constraint in older Supabase databases
            const isTypeConstraintErr = txErr.code === '23514' || 
              txErr.message?.includes('check constraint') || 
              txErr.message?.includes('transactions_type_check') || 
              txErr.message?.includes('type');

            if (isTypeConstraintErr) {
              const fallbackTypeBatch = batch.map(row => {
                if (row.type === 'CC_PAYMENT') {
                  const prefix = '[CC_PAYMENT]';
                  const newNotes = row.notes ? (row.notes.startsWith(prefix) ? row.notes : `${prefix} ${row.notes}`) : prefix;
                  return {
                    ...row,
                    type: 'TRANSFER',
                    notes: newNotes,
                  };
                }
                return row;
              });
              const { error: typeFbErr } = await client.from('transactions').upsert(fallbackTypeBatch, { onConflict: 'id' });
              if (!typeFbErr) {
                success = true;
              }
            }

            // 2. Fallback retry stripping transfer / receive / statement_close_date if column missing in DB schema cache
            if (!success && (txErr.code === 'PGRST204' || txErr.message?.includes('transfer_amount') || txErr.message?.includes('transfer_currency') || txErr.message?.includes('receive_amount') || txErr.message?.includes('receive_currency') || txErr.message?.includes('statement_close_date'))) {
              const fallbackBatch = batch.map(({ transfer_amount, transfer_currency, receive_amount, receive_currency, statement_close_date, ...rest }) => rest);
              const { error: fbErr } = await client.from('transactions').upsert(fallbackBatch, { onConflict: 'id' });
              if (!fbErr) {
                success = true;
              }
            }

            // 3. Fallback minimal columns on final attempt
            if (!success && attempt === 3) {
              for (const row of batch) {
                const minimalRow: any = {
                  id: row.id,
                  user_id: row.user_id,
                  date: row.date,
                  title: row.title,
                  amount: row.amount,
                  currency: row.currency,
                  category: row.category,
                  account: row.account,
                  type: row.type === 'CC_PAYMENT' ? 'TRANSFER' : row.type,
                  to_account: row.to_account,
                  installments: row.installments,
                  notes: row.type === 'CC_PAYMENT' ? `[CC_PAYMENT] ${row.notes || ''}`.trim() : row.notes,
                };
                await client.from('transactions').upsert(minimalRow, { onConflict: 'id' });
              }
              success = true;
            }

            if (!success && attempt < 3) {
              await new Promise(r => setTimeout(r, attempt * 200));
            }
          }
        }
      }
    }

    // 2. Categories upsert
    if (data.categories && data.categories.length > 0) {
      const catRows = data.categories.map(c => {
        const { id: rowId, userId: targetUserId } = resolveSyncId(c.id, userId, firstForeignOwner);
        return {
          id: rowId,
          user_id: targetUserId,
          name: c.name,
          type: c.type || 'BOTH',
          color: c.description || '#64748b',
        };
      });

      const { error: catErr } = await client.from('categories').upsert(catRows, { onConflict: 'id' });
      if (catErr) {
        console.warn('Categories upsert notice:', catErr.message || catErr);
      }
    }

    // 3. Accounts upsert
    if (data.accounts && data.accounts.length > 0) {
      const accRows = data.accounts.map(a => {
        const { id: rowId, userId: targetUserId } = resolveSyncId(a.id, userId, firstForeignOwner);
        const cleanName = a.name ? a.name.replace(' (Shared)', '') : 'Account';
        return {
          id: rowId,
          user_id: targetUserId,
          name: cleanName,
          type: a.type || 'CHECKING',
          currency: a.currency || 'ARS',
          initial_balance: a.initialBalance || 0,
          is_shared: a.isShared || false,
          shared_members: a.sharedMembers || [],
          closing_rule: a.closingRule ? a.closingRule : null,
        };
      });

      const { error: accErr } = await client.from('accounts').upsert(accRows, { onConflict: 'id' });
      if (accErr) {
        console.error('Error upserting accounts to Supabase:', accErr);
        // Fallback if closing_rule, is_shared, or shared_members columns do not exist in target database
        if (accErr.code === 'PGRST204' || accErr.message?.includes('closing_rule') || accErr.message?.includes('is_shared') || accErr.message?.includes('shared_members')) {
          const fallbackAccRows = accRows.map(({ closing_rule, is_shared, shared_members, ...rest }) => rest);
          const { error: fbAccErr } = await client.from('accounts').upsert(fallbackAccRows, { onConflict: 'id' });
          if (fbAccErr) console.error('Fallback accounts upsert error:', fbAccErr);
        }
      }
    }

    // 4. Budgets upsert or clear
    if (data.budgets && data.budgets.length > 0) {
      const budRows = data.budgets.map(b => {
        const targetUserId = firstForeignOwner || userId;
        return {
          id: `${targetUserId}_${b.category}`,
          user_id: targetUserId,
          category: b.category,
          monthly_limit: b.monthlyLimitARS,
          currency: 'ARS',
        };
      });

      const { error: budErr } = await client.from('budgets').upsert(budRows, { onConflict: 'id' });
      if (budErr) console.error('Error upserting budgets to Supabase:', budErr);
    } else if (data.budgets && data.budgets.length === 0) {
      const { error: delBudErr } = await client.from('budgets').delete().eq('user_id', userId);
      if (delBudErr) console.error('Error clearing budgets in Supabase:', delBudErr);
    }

    // 5. User Settings upsert (CC Rules, CC Classification map, Period Statuses, Custom Balances, Account Configs, Category Configs)
    const ccRulesMapFromAccs: Record<string, CreditCardClosingRule> = {};
    const ccMapFromAccs: Record<string, boolean> = {};
    const accountConfigs: Record<string, { order?: number; isHiddenFromNewTx?: boolean; icon?: any }> = {
      ...(data.settings?.accountConfigs || {})
    };

    (data.accounts || []).forEach((a, idx) => {
      if (a.closingRule) {
        ccRulesMapFromAccs[a.name] = a.closingRule;
      }
      ccMapFromAccs[a.name] = a.type === 'CREDIT_CARD';
      
      const cleanName = a.name.replace(' (Shared)', '');
      const itemConfig = {
        order: a.order !== undefined ? a.order : idx,
        isHiddenFromNewTx: !!a.isHiddenFromNewTx,
        icon: a.icon
      };
      accountConfigs[cleanName] = itemConfig;
      accountConfigs[cleanName.toLowerCase()] = itemConfig;
      if (a.name !== cleanName) {
        accountConfigs[a.name] = itemConfig;
        accountConfigs[a.name.toLowerCase()] = itemConfig;
      }
    });

    const categoryConfigs: Record<string, { isHiddenFromNewTx?: boolean; color?: string; type?: string }> = {
      ...(data.settings?.categoryConfigs || {})
    };

    (data.categories || []).forEach(c => {
      const itemConfig = {
        isHiddenFromNewTx: !!c.isHiddenFromNewTx,
        color: c.description,
        type: c.type,
      };
      categoryConfigs[c.name] = itemConfig;
      categoryConfigs[c.name.toLowerCase()] = itemConfig;
    });

    const isTourCompleted = data.settings?.onboardingCompleted ?? (
      typeof window !== 'undefined' && (
        localStorage.getItem('levlev_onboarding_completed') === 'true' ||
        localStorage.getItem('finlev_onboarding_completed') === 'true' ||
        localStorage.getItem('finance_app_onboarding_completed') === 'true' ||
        (data.transactions && data.transactions.length > 0)
      )
    );

    // Re-read the cloud links right before building the document: the early read happened before the
    // (possibly long) transaction upload, and every ms between this read and the write is a lost-update window.
    try {
      const freshRes = await client.from('user_settings').select('settings').eq('user_id', userId).maybeSingle();
      if (!freshRes.error) {
        const rawFresh = freshRes.data?.settings;
        const parsedFresh = typeof rawFresh === 'string' ? JSON.parse(rawFresh) : rawFresh;
        if (parsedFresh && parsedFresh.txLinks && typeof parsedFresh.txLinks === 'object') {
          remoteTxLinks = mergeStoredLinks(remoteTxLinks, parsedFresh.txLinks);
        }
      }
    } catch { /* keep the early read */ }
    const settingsObj = {
      ccRulesMap: { ...ccRulesMapFromAccs, ...(data.settings?.ccRulesMap || {}) },
      ccMap: { ...ccMapFromAccs, ...(data.settings?.ccMap || {}) },
      ccPeriodStatuses: data.settings?.ccPeriodStatuses || {},
      ccClosingDateOverrides: data.settings?.ccClosingDateOverrides || {},
      customBalances: data.settings?.customBalances || {},
      workspaceSharing: data.settings?.workspaceSharing || {},
      accountConfigs: accountConfigs,
      accountsList: data.accounts || [],
      categoryConfigs: categoryConfigs,
      categoriesList: data.categories || [],
      hiddenCategoryIds: data.settings?.hiddenCategoryIds || (data.categories || []).filter(c => c.isHiddenFromNewTx).map(c => c.id || c.name),
      recurringRules: data.recurringRules || data.settings?.recurringRules || [],
      nonRecurringKeys: data.nonRecurringKeys || data.settings?.nonRecurringKeys || [],
      onboardingCompleted: !!isTourCompleted,
      localCurrency: data.settings?.localCurrency || (typeof window !== 'undefined' ? localStorage.getItem('finance_app_local_currency') || undefined : undefined),
      displayCurrency: data.settings?.displayCurrency || (typeof window !== 'undefined' ? localStorage.getItem('finance_app_display_currency') || undefined : undefined),
      enabledCurrencies: data.settings?.enabledCurrencies || (typeof window !== 'undefined' ? (() => {
        try {
          const s = localStorage.getItem('finance_app_enabled_currencies');
          return s ? JSON.parse(s) : undefined;
        } catch { return undefined; }
      })() : undefined),
      debts: data.settings?.debts || (typeof window !== 'undefined' ? (() => {
        try {
          const raw = localStorage.getItem('levlev_debts_list') || localStorage.getItem('finance_app_debts');
          return raw ? JSON.parse(raw) : undefined;
        } catch { return undefined; }
      })() : undefined),
      debtStrategy: data.settings?.debtStrategy || (typeof window !== 'undefined' ? localStorage.getItem('levlev_debt_strategy') || undefined : undefined),
      debtExtraPayment: data.settings?.debtExtraPayment !== undefined ? data.settings.debtExtraPayment : (typeof window !== 'undefined' ? (() => {
        const raw = localStorage.getItem('levlev_debt_extra_payment');
        return raw !== null ? parseFloat(raw) : undefined;
      })() : undefined),
      dismissedRecurring: data.settings?.dismissedRecurring || (typeof window !== 'undefined' ? (() => {
        try {
          const raw = localStorage.getItem('levlev_dismissed_recurring') || localStorage.getItem('finance_app_dismissed_recurring');
          return raw ? JSON.parse(raw) : undefined;
        } catch { return undefined; }
      })() : undefined),
      tabSettings: data.settings?.tabSettings || (typeof window !== 'undefined' ? (() => {
        try {
          const raw = localStorage.getItem('finance_app_tab_customization') || localStorage.getItem('levlev_tab_customization');
          return raw ? JSON.parse(raw) : undefined;
        } catch { return undefined; }
      })() : undefined),
      reportSettings: data.settings?.reportSettings || (typeof window !== 'undefined' ? (() => {
        try {
          const raw = localStorage.getItem('finance_app_selected_reports') || localStorage.getItem('levlev_selected_reports');
          return raw ? JSON.parse(raw) : undefined;
        } catch { return undefined; }
      })() : undefined),
      installmentPlans: data.installmentPlans || data.settings?.installmentPlans || (typeof window !== 'undefined' ? (() => {
        try {
          const raw = localStorage.getItem('levlev_installment_plans');
          return raw ? JSON.parse(raw) : undefined;
        } catch { return undefined; }
      })() : undefined),
      txPlanIds: (() => {
        const idsMap: Record<string, string> = {};
        (data.transactions || []).forEach(t => {
          const pId = t.planId || t.installmentPlanId;
          if (pId) idsMap[t.id] = pId;
        });
        return Object.keys(idsMap).length > 0 ? idsMap : undefined;
      })(),
      txLinks: (() => {
        const merged = mergeStoredLinks(toStoredLinks(data.transactions || []), remoteTxLinks, id => isTombstoned(id, tombstoneUnion));
        return Object.keys(merged).length > 0 ? merged : undefined;
      })(),
      // Egress: this map used to carry a third copy of every receipt image
      // (base64 dataUrl included), which made the single user_settings row ~1 MB
      // and that whole row is downloaded on every pull. The image bytes already
      // live in transaction_attachments and in the transaction row; only the
      // metadata (name, size, type) belongs here.
      txAttachments: (() => {
        const attMap: Record<string, any[]> = {};
        (data.transactions || []).forEach(t => {
          if (t.attachments && t.attachments.length > 0) {
            attMap[t.id] = t.attachments.map(a => ({ ...a, dataUrl: undefined }));
          }
        });
        return Object.keys(attMap).length > 0 ? attMap : undefined;
      })(),
      deletedTxIds: Array.from(tombstoneUnion).slice(-1000),
    };

    if (remoteSettingsRead) {
      try {
        const { error: setErr } = await client.from('user_settings').upsert({
          id: `${userId}_settings`,
          user_id: userId,
          settings: settingsObj,
          updated_at: new Date().toISOString(),
        }, { onConflict: 'id' });

        if (setErr) {
          console.warn('User settings sync note (user_settings table):', setErr.message);
        }
        if (!setErr && settingsObj.txLinks) {
          await reconcileTxLinksAfterWrite(client, userId, settingsObj.txLinks as StoredLinkMap, tombstoneUnion);
        }
      } catch (e) {
        console.warn('user_settings table sync catch:', e);
      }
    } else {
      // Never overwrite the settings document (which carries the cloud
      // tombstones) without having read it first: a blind write can wipe
      // deletedTxIds recorded by other devices.
      console.warn('Skipped user_settings upload: cloud tombstones unreadable this round.');
      // The settings upsert above was skipped, so updated_at would stay stale
      // and other devices' sync fingerprint would miss this save. Bump it with
      // a column-scoped update instead (never an upsert of a partial row).
      await touchSettingsUpdatedAt(client, userId);
    }

    // 6. Purge any pending cached deleted transactions in Supabase
    const pendingDeleted = unionTombstones(getDeletedTxIds(), remoteTombstones);
    if (pendingDeleted.size > 0) {
      const pendingIds = Array.from(pendingDeleted);
      const queryIds: string[] = [];
      pendingIds.forEach(id => {
        if (!id) return;
        queryIds.push(id);
        const clean = id.includes('_') ? id.split('_').slice(1).join('_') : id;
        queryIds.push(clean);
        if (!id.startsWith(userId)) queryIds.push(`${userId}_${id}`);
        if (!clean.startsWith(userId)) queryIds.push(`${userId}_${clean}`);
      });
      const uniqueQueryIds = Array.from(new Set(queryIds));
      await client.from('transactions').delete().in('id', uniqueQueryIds);
    }

    // Egress: this save just changed the cloud fingerprint. Remember it so the
    // next 45s tick of every open tab does not pull the whole dataset back.
    try {
      const knownTxIds = new Set<string>();
      (data.transactions || []).forEach(t => {
        if (!t || !t.id) return;
        knownTxIds.add(t.id);
        knownTxIds.add(t.id.includes('_') ? t.id.split('_').slice(1).join('_') : t.id);
      });
      const knownTombstones = new Set<string>();
      pendingDeleted.forEach(id => {
        if (!id) return;
        knownTombstones.add(id);
        knownTombstones.add(id.includes('_') ? id.split('_').slice(1).join('_') : id);
      });
      await rememberFingerprintAfterOwnWrite(client, userId, knownTxIds, knownTombstones);
    } catch {
      // Never let the fingerprint bookkeeping break a save that already landed.
    }

    return true;
  } catch (err) {
    console.error('Error syncing data to Supabase:', err);
    if (!options?.skipEnqueue) {
      enqueueMutation('SAVE_ALL', data);
      console.log('[SupabaseSync] Network error: Queued SAVE_ALL mutation for retry.');
    }
    return false;
  }
}

export async function deleteTransactionFromSupabase(
  txId: string | string[],
  options?: { skipEnqueue?: boolean }
): Promise<boolean> {
  const idsArr = Array.isArray(txId) ? txId : [txId];
  if (idsArr.length === 0) return true;

  addDeletedTxIds(idsArr);

  if (!isNetworkOnline()) {
    if (!options?.skipEnqueue) {
      enqueueMutation('DELETE_TRANSACTION', idsArr);
      console.log('[SupabaseSync] Offline: Queued DELETE_TRANSACTION mutation for', idsArr);
    }
    return true;
  }

  const client = getSupabaseClient();
  if (!client) return true;

  try {
    const { data: { session } } = await client.auth.getSession();
    if (!session?.user) return true;

    const userId = session.user.id;
    const queryIds: string[] = [];
    idsArr.forEach(id => {
      if (!id) return;
      queryIds.push(id);
      const cleanId = id.includes('_') ? id.split('_').slice(1).join('_') : id;
      queryIds.push(cleanId);
      if (!id.startsWith(userId)) {
        queryIds.push(`${userId}_${id}`);
      }
      if (!cleanId.startsWith(userId)) {
        queryIds.push(`${userId}_${cleanId}`);
      }
    });
    const uniqueQueryIds = Array.from(new Set(queryIds));

    // Preferred path (post-migration DBs): the delete_transactions RPC
    // tombstones and deletes atomically, so a concurrent whole-list save can
    // never resurrect the row. Fall back to the legacy raw delete when the
    // function is not deployed yet (undefined function / not in schema cache).
    let deleted = false;
    const { error: rpcErr } = await client.rpc('delete_transactions', { ids: uniqueQueryIds });
    if (!rpcErr) {
      deleted = true;
    } else if (rpcErr.code !== '42883' && rpcErr.code !== 'PGRST202') {
      console.error('Error deleting transaction via delete_transactions RPC:', rpcErr);
      if (!options?.skipEnqueue) {
        enqueueMutation('DELETE_TRANSACTION', idsArr);
      }
      return false;
    }

    if (!deleted) {
      const { error } = await client
        .from('transactions')
        .delete()
        .in('id', uniqueQueryIds);

      if (error) {
        console.error('Error deleting transaction from Supabase:', error);
        if (!options?.skipEnqueue) {
          enqueueMutation('DELETE_TRANSACTION', idsArr);
        }
        return false;
      }
    }

    try {
      await client
        .from('transaction_attachments')
        .delete()
        .in('transaction_id', uniqueQueryIds);
    } catch (e) {
      // Ignored if table does not exist
    }

    // Immediately persist cloud tombstones in user_settings so any other device immediately gets them
    try {
      const currentLocalTombstones = Array.from(getDeletedTxIds()).slice(-1000);
      const setRes = await client.from('user_settings').select('settings').eq('user_id', userId).maybeSingle();
      let existingSettings: Record<string, any> = {};
      if (setRes?.data?.settings) {
        existingSettings = typeof setRes.data.settings === 'string'
          ? JSON.parse(setRes.data.settings)
          : setRes.data.settings;
      }
      const remoteTombstones = Array.isArray(existingSettings.deletedTxIds) ? existingSettings.deletedTxIds : [];
      const mergedTombstones = Array.from(new Set([...remoteTombstones, ...currentLocalTombstones, ...uniqueQueryIds])).slice(-1000);
      
      await client.from('user_settings').upsert({
        id: `${userId}_settings`,
        user_id: userId,
        settings: {
          ...existingSettings,
          deletedTxIds: mergedTombstones,
        },
        updated_at: new Date().toISOString(),
      }, { onConflict: 'id' });
    } catch (settErr) {
      console.warn('Failed to update cloud tombstones in deleteTransactionFromSupabase:', settErr);
    }

    // Do NOT removeDeletedTxIds(idsArr) - keep tombstones permanently in cache
    return true;
  } catch (e) {
    console.error('Exception deleting transaction from Supabase:', e);
    if (!options?.skipEnqueue) {
      enqueueMutation('DELETE_TRANSACTION', idsArr);
    }
    return false;
  }
}

/**
 * Direct sync for transaction attachments.
 * Updates the transaction record, dedicated transaction_attachments table,
 * and user_settings fallback for immediate persistence.
 */
export async function saveTransactionAttachmentsToSupabase(
  txId: string,
  attachments: TransactionAttachment[],
  deletedAttachmentId?: string,
  options?: { skipEnqueue?: boolean }
): Promise<boolean> {
  if (!isNetworkOnline()) {
    if (!options?.skipEnqueue) {
      enqueueMutation('SAVE_ATTACHMENTS', { txId, attachments, deletedAttachmentId });
      console.log('[SupabaseSync] Offline: Queued SAVE_ATTACHMENTS mutation for tx', txId);
    }
    return true;
  }

  const client = getSupabaseClient();
  if (!client) return false;

  try {
    const { data: { session } } = await client.auth.getSession();
    if (!session?.user) return false;

    const userId = session.user.id;
    const targetTxId = txId.startsWith(userId) ? txId : `${userId}_${txId}`;
    const cleanId = txId.includes('_') ? txId.split('_').slice(1).join('_') : txId;
    const idCandidates = Array.from(new Set([txId, targetTxId, cleanId]));

    // Resolve exact transaction row ID in database
    let matchedTxId = txId;
    try {
      const { data: foundTx } = await client
        .from('transactions')
        .select('id')
        .in('id', idCandidates)
        .limit(1)
        .maybeSingle();
      if (foundTx?.id) {
        matchedTxId = foundTx.id;
        idCandidates.push(matchedTxId);
      }
    } catch {}

    // 1. If an attachment was explicitly deleted, delete it directly by its unique attachment id
    if (deletedAttachmentId) {
      try {
        await client
          .from('transaction_attachments')
          .delete()
          .eq('id', deletedAttachmentId);
      } catch {}
    }

    // 2. Update transactions table attachments column directly (if column exists)
    try {
      await client
        .from('transactions')
        .update({ attachments: attachments && attachments.length > 0 ? attachments : [] })
        .in('id', idCandidates);
    } catch (e) {
      // Ignored if column doesn't exist
    }

    // 3. Sync to dedicated transaction_attachments table (if table exists)
    try {
      // Delete any removed attachments for this transaction
      await client
        .from('transaction_attachments')
        .delete()
        .in('transaction_id', idCandidates);

      if (attachments && attachments.length > 0) {
        const rows = attachments.map(att => ({
          id: att.id,
          transaction_id: matchedTxId,
          user_id: userId,
          name: att.name,
          size: att.size,
          original_size: att.originalSize || att.size,
          type: att.type,
          data_url: att.dataUrl,
          created_at: att.uploadedAt || new Date().toISOString(),
        }));
        await client.from('transaction_attachments').upsert(rows, { onConflict: 'id' });
      }
    } catch (e) {
      // Ignored if table doesn't exist
    }

    // 4. Keep user_settings txAttachments map in sync as fallback
    try {
      const { data: setRow } = await client
        .from('user_settings')
        .select('settings')
        .eq('user_id', userId)
        .maybeSingle();

      const currSettings = (setRow && setRow.settings)
        ? (typeof setRow.settings === 'string' ? JSON.parse(setRow.settings) : setRow.settings)
        : {};

      const txAttachments = currSettings.txAttachments || {};
      if (attachments && attachments.length > 0) {
        // Metadata only: the image bytes stay in transaction_attachments (and in
        // the transaction row). Keeping a base64 copy here made user_settings
        // ~1 MB, and every pull downloads that row.
        const metadataOnly = attachments.map(a => ({ ...a, dataUrl: undefined }));
        idCandidates.forEach(candidate => {
          txAttachments[candidate] = metadataOnly;
        });
      } else {
        idCandidates.forEach(candidate => {
          delete txAttachments[candidate];
        });
      }

      await client.from('user_settings').upsert({
        id: `${userId}_settings`,
        user_id: userId,
        settings: {
          ...currSettings,
          txAttachments,
        },
        updated_at: new Date().toISOString(),
      }, { onConflict: 'id' });
    } catch (e) {
      // Fallback
    }

    return true;
  } catch (err) {
    console.warn('saveTransactionAttachmentsToSupabase failed:', err);
    if (!options?.skipEnqueue) {
      enqueueMutation('SAVE_ATTACHMENTS', { txId, attachments, deletedAttachmentId });
    }
    return false;
  }
}

/**
 * Explicit helper to delete a transaction attachment from Supabase with full atomicity.
 */
export async function deleteTransactionAttachmentFromSupabase(
  txId: string,
  attachmentId: string,
  remainingAttachments: TransactionAttachment[],
  options?: { skipEnqueue?: boolean }
): Promise<boolean> {
  if (!isNetworkOnline()) {
    if (!options?.skipEnqueue) {
      enqueueMutation('DELETE_ATTACHMENT', { txId, attachmentId, remainingAttachments });
      console.log('[SupabaseSync] Offline: Queued DELETE_ATTACHMENT mutation.');
    }
    return true;
  }
  return saveTransactionAttachmentsToSupabase(txId, remainingAttachments, attachmentId, options);
}

export async function deleteCategoryFromSupabase(
  catName: string,
  options?: { skipEnqueue?: boolean }
): Promise<boolean> {
  if (!isNetworkOnline()) {
    if (!options?.skipEnqueue) {
      enqueueMutation('DELETE_CATEGORY', catName);
      console.log('[SupabaseSync] Offline: Queued DELETE_CATEGORY mutation for', catName);
    }
    return true;
  }

  const client = getSupabaseClient();
  if (!client) return false;

  try {
    const { data: { session } } = await client.auth.getSession();
    if (!session?.user) return false;

    const cleanName = catName ? catName.replace(' (Shared)', '') : catName;

    const { error } = await client
      .from('categories')
      .delete()
      .eq('name', cleanName);
    if (error) {
      console.error('Error deleting category from Supabase:', error);
      if (!options?.skipEnqueue) {
        enqueueMutation('DELETE_CATEGORY', catName);
      }
      return false;
    }
    // This path writes no settings row: bump updated_at so the sync
    // fingerprint on other devices notices the deletion.
    await touchSettingsUpdatedAt(client, session.user.id);
    return true;
  } catch (e) {
    if (!options?.skipEnqueue) {
      enqueueMutation('DELETE_CATEGORY', catName);
    }
    return false;
  }
}

export async function deleteAccountFromSupabase(
  accName: string,
  options?: { skipEnqueue?: boolean }
): Promise<boolean> {
  if (!isNetworkOnline()) {
    if (!options?.skipEnqueue) {
      enqueueMutation('DELETE_ACCOUNT', accName);
      console.log('[SupabaseSync] Offline: Queued DELETE_ACCOUNT mutation for', accName);
    }
    return true;
  }

  const client = getSupabaseClient();
  if (!client) return false;

  try {
    const { data: { session } } = await client.auth.getSession();
    if (!session?.user) return false;

    const cleanName = accName ? accName.replace(' (Shared)', '') : accName;

    const { error } = await client
      .from('accounts')
      .delete()
      .eq('name', cleanName);
    if (error) {
      console.error('Error deleting account from Supabase:', error);
      if (!options?.skipEnqueue) {
        enqueueMutation('DELETE_ACCOUNT', accName);
      }
      return false;
    }
    // This path writes no settings row: bump updated_at so the sync
    // fingerprint on other devices notices the deletion.
    await touchSettingsUpdatedAt(client, session.user.id);
    return true;
  } catch (e) {
    if (!options?.skipEnqueue) {
      enqueueMutation('DELETE_ACCOUNT', accName);
    }
    return false;
  }
}

/**
 * Universal executor for flushing queued offline mutations.
 */
export async function executeQueuedMutation(mutation: QueuedMutation): Promise<boolean> {
  const options = { skipEnqueue: true };
  switch (mutation.type) {
    case 'SAVE_ALL':
      return await saveAllUserDataToSupabase(mutation.payload, options);
    case 'DELETE_TRANSACTION':
      return await deleteTransactionFromSupabase(mutation.payload, options);
    case 'SAVE_ATTACHMENTS':
      return await saveTransactionAttachmentsToSupabase(
        mutation.payload.txId,
        mutation.payload.attachments,
        mutation.payload.deletedAttachmentId,
        options
      );
    case 'DELETE_ATTACHMENT':
      return await deleteTransactionAttachmentFromSupabase(
        mutation.payload.txId,
        mutation.payload.attachmentId,
        mutation.payload.remainingAttachments,
        options
      );
    case 'DELETE_CATEGORY':
      return await deleteCategoryFromSupabase(mutation.payload, options);
    case 'DELETE_ACCOUNT':
      return await deleteAccountFromSupabase(mutation.payload, options);
    default:
      return true;
  }
}

export async function deleteAllUserDataFromSupabase(): Promise<boolean> {
  const client = getSupabaseClient();
  if (!client) return false;

  try {
    const { data: { session } } = await client.auth.getSession();
    if (!session?.user) return false;

    const userId = session.user.id;

    const [txDel, budDel, catDel, accDel] = await Promise.all([
      client.from('transactions').delete().eq('user_id', userId),
      client.from('budgets').delete().eq('user_id', userId),
      client.from('categories').delete().eq('user_id', userId),
      client.from('accounts').delete().eq('user_id', userId),
    ]);

    if (txDel.error) console.error('Error deleting transactions from Supabase:', txDel.error);
    if (budDel.error) console.error('Error deleting budgets from Supabase:', budDel.error);
    if (catDel.error) console.error('Error deleting categories from Supabase:', catDel.error);
    if (accDel.error) console.error('Error deleting accounts from Supabase:', accDel.error);

    return true;
  } catch (err) {
    console.error('Error deleting user data from Supabase:', err);
    return false;
  }
}

// ---------------------------------------------------------------------------
// Delta upsert: write only the rows this device created or edited, and confirm
// they exist in the cloud before they leave the pending set.
//
// saveAllUserDataWithClient re-uploads the whole state in batches and confirms
// nothing; a session that closes mid-save loses the new row with no error and
// no tombstone (Premium Kosher, 2026-12-14). This path is small and verified:
// one batch, then a select of the ids that were just written.
// ---------------------------------------------------------------------------

export interface DeltaUpsertResult {
  ok: boolean;
  /** Cloud ids confirmed present after the write. */
  confirmed: string[];
  /** Ids (as sent by the app) that were skipped or not confirmed. */
  missing: string[];
}

export async function upsertTransactionsToSupabase(
  rows: Transaction[],
  options: { accounts?: AccountItem[]; userId?: string; client?: SupabaseClient } = {}
): Promise<DeltaUpsertResult> {
  const wanted = (rows || []).filter((t) => t && !!t.id);
  const attempted = wanted.map((t) => t.id);
  if (wanted.length === 0) return { ok: true, confirmed: [], missing: [] };
  if (!isNetworkOnline()) return { ok: false, confirmed: [], missing: attempted };

  const client = options.client || getSupabaseClient();
  if (!client) return { ok: false, confirmed: [], missing: attempted };

  try {
    const { data: { session } } = await client.auth.getSession();
    const userId = session?.user?.id || options.userId;
    if (!userId) {
      // No session is not success: the caller must keep the rows pending.
      console.warn('[SupabaseSync] Delta upsert skipped: no authenticated session.');
      return { ok: false, confirmed: [], missing: attempted };
    }

    const serverTombstones = await fetchServerTombstoneIds(client);
    const tombstones = unionTombstones(getDeletedTxIds(), serverTombstones);
    const active = filterActiveTransactions(wanted, tombstones);
    if (active.length === 0) {
      // Every row is tombstoned: deleted on purpose on another device.
      return { ok: true, confirmed: [], missing: [] };
    }

    const accountOwnerMap: Record<string, string> = {};
    let firstForeignOwner: string | undefined;
    (options.accounts || []).forEach((a) => {
      if (a && a.id && a.id.includes('_')) {
        const parts = a.id.split('_');
        if (parts[0].length === 36) {
          accountOwnerMap[a.name] = parts[0];
          if (parts[0] !== userId && !firstForeignOwner) firstForeignOwner = parts[0];
        }
      }
    });

    const payload = active.map((t) => mapTransactionRow(t, userId, accountOwnerMap, firstForeignOwner));
    const ids = payload.map((r) => r.id);

    const batchSize = 250;
    let wrote = true;
    for (let i = 0; i < payload.length; i += batchSize) {
      const batch = payload.slice(i, i + batchSize);
      const { error } = await client.from('transactions').upsert(batch, { onConflict: 'id' });
      if (!error) continue;
      if (error.message?.includes('is tombstoned')) {
        // Deleted on another device: record it so this row drops out locally too.
        mergeDeletedTxIds(ids);
        continue;
      }
      // Strip columns an older deployed schema may not have, then retry once.
      const fallback = batch.map(({ transfer_amount, transfer_currency, receive_amount, receive_currency, statement_close_date, ...rest }) => rest);
      const { error: fbErr } = await client.from('transactions').upsert(fallback, { onConflict: 'id' });
      if (fbErr) {
        console.warn('[SupabaseSync] Delta upsert failed:', fbErr.message || fbErr);
        wrote = false;
      }
    }

    // Confirm what actually landed: only confirmed rows leave the pending set.
    const confirmed: string[] = [];
    for (let i = 0; i < ids.length; i += 200) {
      const slice = ids.slice(i, i + 200);
      const { data: found, error: findErr } = await client.from('transactions').select('id').in('id', slice);
      if (findErr || !Array.isArray(found)) continue;
      found.forEach((r: any) => { if (r?.id) confirmed.push(String(r.id)); });
    }

    if (confirmed.length > 0) {
      // Let other devices' fingerprint notice this write.
      await touchSettingsUpdatedAt(client, userId);
    }

    const confirmedSet = new Set(confirmed);
    const missing = attempted.filter((id) => !confirmedSet.has(id) && !confirmedSet.has(`${userId}_${id}`));
    return { ok: wrote && missing.length === 0, confirmed, missing };
  } catch (e) {
    console.warn('[SupabaseSync] Delta upsert error:', e);
    return { ok: false, confirmed: [], missing: attempted };
  }
}
