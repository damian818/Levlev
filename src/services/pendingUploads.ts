/**
 * Rows created or edited on this device that Supabase has not confirmed yet.
 *
 * The in-memory `locallyCreatedTxIdsRef` in App.tsx only protects a row while
 * the page lives. If the upload never lands (tab closed mid-save, missing
 * session, network drop) the next pull's merge used to discard the row: it was
 * not in the cloud, not in that in-memory set and not in the offline queue, so
 * it vanished with no tombstone and no error (Premium Kosher, 2026-12-14).
 *
 * This set is persisted so a row survives reloads and is retried until Supabase
 * confirms it. Ids are stored in both forms (raw and un-prefixed) because the
 * same row is `tx-…` right after it is created and `<user_id>_tx-…` after a
 * pull (see resolveSyncId in supabaseSync.ts).
 */

const PENDING_KEY = 'levlev_pending_upload_ids';
const MAX_PENDING = 500;

export function cleanTxId(id: string): string {
  if (!id) return '';
  return id.includes('_') ? id.split('_').slice(1).join('_') : id;
}

function readRaw(): string[] {
  try {
    const raw = localStorage.getItem(PENDING_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((id) => typeof id === 'string' && id.length > 0) : [];
  } catch {
    return [];
  }
}

function writeRaw(ids: Iterable<string>): Set<string> {
  const arr = Array.from(new Set(Array.from(ids).filter((id) => !!id))).slice(-MAX_PENDING);
  try {
    localStorage.setItem(PENDING_KEY, JSON.stringify(arr));
  } catch {
    /* quota or private mode: the in-memory set still protects this page */
  }
  return new Set(arr);
}

/** Every persisted pending id (both forms). */
export function getPendingUploadIds(): Set<string> {
  return new Set(readRaw());
}

/** Add ids (and their un-prefixed form) to the pending set. Returns the new set. */
export function addPendingUploadIds(ids: Array<string | undefined | null>): Set<string> {
  const current = getPendingUploadIds();
  ids.forEach((id) => {
    if (!id) return;
    current.add(id);
    const clean = cleanTxId(id);
    if (clean) current.add(clean);
  });
  return writeRaw(current);
}

/** Drop ids (both forms, plus the owner-prefixed variants) once the cloud confirmed them. */
export function clearPendingUploadIds(ids: Array<string | undefined | null>, userId?: string): Set<string> {
  const current = getPendingUploadIds();
  ids.forEach((id) => {
    if (!id) return;
    const clean = cleanTxId(id);
    [id, clean].forEach((variant) => {
      if (!variant) return;
      current.delete(variant);
      if (userId && !variant.startsWith(userId)) current.delete(`${userId}_${variant}`);
    });
  });
  return writeRaw(current);
}

/** True when the id (in any form) is waiting for confirmation. */
export function isPendingUpload(id: string | undefined | null, pending?: Set<string>): boolean {
  if (!id) return false;
  const set = pending || getPendingUploadIds();
  if (set.has(id)) return true;
  const clean = cleanTxId(id);
  return !!clean && set.has(clean);
}

/** Union helper (pending ids + in-memory session ids + queued ids). */
export function unionPendingIds(
  ...lists: Array<readonly string[] | Set<string> | undefined | null>
): Set<string> {
  const out = new Set<string>();
  for (const list of lists) {
    if (!list) continue;
    for (const id of list) {
      if (!id) continue;
      out.add(id);
      const clean = cleanTxId(id);
      if (clean) out.add(clean);
    }
  }
  return out;
}

/** Test hook. */
export function resetPendingUploadsForTests(): void {
  try {
    localStorage.removeItem(PENDING_KEY);
  } catch {
    /* ignore */
  }
}
