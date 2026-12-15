/**
 * Pure merge between the local transaction list and the pulled cloud list.
 *
 * History: the "STRICT PENDING LOCAL" rule (commit b2cce80, 2026-10-31) fixed
 * the Netflix resurrection bug by discarding local rows that were missing from
 * the pull. It also destroyed rows whose upload never reached Supabase, because
 * absence from the pull was read as "deleted somewhere else".
 *
 * Deletions now leave a tombstone (client + server `delete_transactions` RPC +
 * the `reject_tombstoned_transaction` trigger), so absence alone is no longer
 * evidence of a deletion. The rule here is: a local row survives unless it is
 * tombstoned. Rows that are missing from the pull are kept and re-uploaded,
 * which is what closes the silent-loss hole.
 */
import type { Transaction } from '../types';
import { isTombstoned } from './tombstones';
import { cleanTxId } from './pendingUploads';

export interface MergeTransactionsInput {
  /** Current local state. */
  prev: readonly Transaction[];
  /** Rows returned by the pull. */
  remote: readonly Transaction[];
  /** Union of tombstones (any id form). */
  tombstones: Set<string>;
  /** Ids persisted as "created/edited here, not confirmed by the cloud yet". */
  pendingIds?: Set<string>;
  /** Ids created during this page session (legacy in-memory ref). */
  sessionCreatedIds?: Set<string>;
  /** Ids present in the offline mutation queue. */
  queuedIds?: Set<string>;
  /**
   * Keep local rows that are absent from the pull (default true).
   * Set false only to reproduce the old strict behaviour.
   */
  keepLocalMissing?: boolean;
}

/** Tombstones are matched in both forms: the settings document stores the raw and
 * the un-prefixed id, but a tombstone written only by the RPC (owner-prefixed)
 * must also match the local clean id. */
function expandTombstones(tombstones: Set<string>): Set<string> {
  const out = new Set<string>();
  tombstones.forEach((id) => {
    if (!id) return;
    out.add(id);
    const clean = cleanTxId(id);
    if (clean) out.add(clean);
  });
  return out;
}

function isTracked(id: string, ...sets: Array<Set<string> | undefined>): boolean {
  const clean = cleanTxId(id);
  return sets.some((set) => !!set && (set.has(id) || (!!clean && set.has(clean))));
}

/** Local rows kept + remote rows, deduped by id, tombstones excluded. */
export function mergeLocalTransactions({
  prev,
  remote,
  tombstones,
  pendingIds,
  sessionCreatedIds,
  queuedIds,
  keepLocalMissing = true,
}: MergeTransactionsInput): Transaction[] {
  const tombs = expandTombstones(tombstones);
  const remoteRows = (remote || []).filter((t) => t && !!t.id && !isTombstoned(t.id, tombs));

  const remoteIds = new Set<string>();
  remoteRows.forEach((t) => {
    remoteIds.add(t.id);
    const clean = cleanTxId(t.id);
    if (clean) remoteIds.add(clean);
  });

  const localKept = (prev || []).filter((t) => {
    if (!t || !t.id) return false;
    if (isTombstoned(t.id, tombs)) return false;
    const clean = cleanTxId(t.id);
    if (remoteIds.has(t.id) || (!!clean && remoteIds.has(clean))) return false;
    if (isTracked(t.id, pendingIds, sessionCreatedIds, queuedIds)) return true;
    return keepLocalMissing;
  });

  const merged: Transaction[] = [];
  const seen = new Set<string>();
  [...localKept, ...remoteRows].forEach((t) => {
    if (!t || !t.id || seen.has(t.id)) return;
    seen.add(t.id);
    merged.push(t);
  });
  return merged;
}
