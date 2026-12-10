import type { ServiceClient } from "./service-client.ts";
import { checkoutCutoff } from "./document-checkout.ts";
import { logDocumentEvent } from "./document-events-log.ts";

/** Removed versions deleted in one call to the database. */
const BATCH = 500;

/**
 * Deletes for good one batch of the removed files that have been in the
 * recycle bin longer than the organisation keeps them. The database picks them
 * (sweep_bin: never a file on hold or still retained, nor one under a client or
 * engagement on hold, by its own "today"), writes their history lines and
 * deletes the rows together; their stored objects are removed here. Returns how
 * many went, so the nightly job (bin_sweep) knows when it is done; a failure
 * is logged and counts as none.
 */
export async function sweepBin(serviceClient: ServiceClient): Promise<number> {
  try {
    const { data, error } = await serviceClient.rpc("sweep_bin", { p_limit: BATCH });
    if (error) throw error;
    const rows = (data ?? []) as Record<string, unknown>[];
    // Rows first: a leftover object is invisible, a row pointing at nothing is a broken download.
    for (const bucket of new Set(rows.map((r) => String(r.bucket)))) {
      const paths = rows.filter((r) => r.bucket === bucket).map((r) => String(r.storage_path));
      const { error: storageError } = await serviceClient.storage.from(bucket).remove(paths);
      if (storageError) console.error(`recycle bin sweep: ${paths.length} stored files left behind in ${bucket}`, storageError.message);
    }
    return rows.length;
  } catch (error) {
    console.error("recycle bin sweep", error);
    return 0;
  }
}

/** Rows of each kind trimmed in one call to the database. */
export const TRIM_BATCH = 5000;

/**
 * Trims one batch of what only grows (trim_history): "opened" lines older
 * than the organisation keeps them, sync log lines older than 90 days and
 * rate-limit buckets left for a day. Returns how many of each went; a failure
 * is logged and counts as none.
 */
export async function trimHistory(serviceClient: ServiceClient): Promise<{ opened: number; syncLog: number; rateLimits: number }> {
  try {
    const { data, error } = await serviceClient.rpc("trim_history", { p_limit: TRIM_BATCH });
    if (error) throw error;
    const went = (data ?? {}) as Record<string, unknown>;
    return { opened: Number(went.opened ?? 0), syncLog: Number(went.syncLog ?? 0), rateLimits: Number(went.rateLimits ?? 0) };
  } catch (error) {
    console.error("history trim", error);
    return { opened: 0, syncLog: 0, rateLimits: 0 };
  }
}

// An upload is given a path before it is filed. One never filed (the app was
// closed, the file was refused) leaves an object no row names.
const UPLOAD_BUCKETS = ["client-documents", "engagement-documents", "feature-request-documents"] as const;
const UPLOAD_TABLES = ["file_versions", "feature_request_documents"] as const;

/** How long an upload may wait to be filed before it counts as left behind. */
export const ORPHAN_AGE_HOURS = 24;
/** Objects cleared on one pass. */
const ORPHAN_BATCH = 100;
/** Paths asked of a table at once, so the request stays short. */
const PATH_CHUNK = 25;

/** The moment before which an unfiled upload has waited long enough. */
export function orphanCutoff(now: Date): string {
  return new Date(now.getTime() - ORPHAN_AGE_HOURS * 60 * 60 * 1000).toISOString();
}

/**
 * The stored objects to clear, by bucket: the candidates no file row names.
 * `registered` is every candidate path some row has, in any of the tables,
 * since a file moving between a client and an engagement is for a moment in
 * one bucket with its row in the other's table. Only the upload buckets are
 * ever touched.
 */
export function orphansByBucket(
  candidates: readonly { bucket: string; path: string }[],
  registered: ReadonlySet<string>,
): Map<string, string[]> {
  const byBucket = new Map<string, string[]>();
  for (const { bucket, path } of candidates) {
    if (!(UPLOAD_BUCKETS as readonly string[]).includes(bucket) || !path || registered.has(path)) continue;
    byBucket.set(bucket, [...(byBucket.get(bucket) ?? []), path]);
  }
  return byBucket;
}

/**
 * Clears one batch of uploads that were never filed: objects in the upload
 * buckets older than a day that no row names, oldest first. Returns how many
 * went; a failure is logged and counts as none.
 */
export async function sweepOrphans(serviceClient: ServiceClient, now: Date): Promise<number> {
  let removed = 0;
  try {
    const { data, error } = await serviceClient.rpc("unregistered_uploads", { p_before: orphanCutoff(now), p_limit: ORPHAN_BATCH });
    if (error) throw error;
    const candidates = ((data ?? []) as Record<string, unknown>[]).map((o) => ({ bucket: String(o.bucket_id), path: String(o.name) }));
    if (candidates.length === 0) return 0;

    // The tables are asked again here, so nothing a row names is ever removed.
    const paths = candidates.map((c) => c.path);
    const registered = new Set<string>();
    for (let i = 0; i < paths.length; i += PATH_CHUNK) {
      for (const table of UPLOAD_TABLES) {
        const { data: rows, error: rowError } = await serviceClient.from(table).select("storage_path").in("storage_path", paths.slice(i, i + PATH_CHUNK));
        if (rowError) throw rowError;
        for (const row of rows ?? []) registered.add(String(row.storage_path));
      }
    }

    for (const [bucket, orphans] of orphansByBucket(candidates, registered)) {
      const { data: gone, error: removeError } = await serviceClient.storage.from(bucket).remove(orphans);
      if (removeError) {
        console.error(`unfiled upload sweep: ${orphans.length} stored files left behind in ${bucket}`, removeError.message);
        continue;
      }
      removed += (gone ?? []).length;
    }
  } catch (error) {
    console.error("unfiled upload sweep", error);
  }
  return removed;
}

/**
 * Clears check-outs that have lapsed (older than eight hours). They already
 * count as none; this only keeps the table small. Returns how many went; a
 * failure is logged and counts as none.
 */
export async function sweepCheckouts(serviceClient: ServiceClient, now: Date): Promise<number> {
  try {
    const { data, error } = await serviceClient.from("document_checkouts").delete().lt("at", checkoutCutoff(now)).select("family_id");
    if (error) throw error;
    return (data ?? []).length;
  } catch (error) {
    console.error("check-out sweep", error);
    return 0;
  }
}

/** What a file is told when its check could not be finished. */
export const UNCHECKED = "This file could not be checked. Upload it again.";

/**
 * Settles the files of bulk uploads that were left "still being checked" with
 * no job to check them: the job was given up on, or never queued. Each is
 * refused as a file that fails a check is (refuse_unchecked_uploads picks
 * them: waiting fifteen minutes, named by no job that waits or runs), its
 * stored object goes and its history says so. Returns how many; a failure is
 * logged and counts as none.
 */
export async function settleUnchecked(serviceClient: ServiceClient): Promise<number> {
  try {
    const { data, error } = await serviceClient.rpc("refuse_unchecked_uploads", { p_note: UNCHECKED, p_limit: 200 });
    if (error) throw error;
    const rows = (data ?? []) as Record<string, unknown>[];
    for (const record of ["client", "engagement"]) {
      const paths = rows.filter((r) => r.record === record).map((r) => String(r.path));
      if (paths.length === 0) continue;
      // Unread, they are never opened: the stored objects go, as a refused file's does.
      const { error: removeError } = await serviceClient.storage.from(`${record}-documents`).remove(paths);
      if (removeError) console.error(`unchecked uploads: ${paths.length} stored files left behind`, removeError.message);
    }
    // No actor: nobody refused them.
    for (const r of rows) {
      await logDocumentEvent(serviceClient, { record: r.record, id: r.version_id, family_id: r.family_id, file_name: r.name }, "refused", null, UNCHECKED);
    }
    return rows.length;
  } catch (error) {
    console.error("unchecked uploads", error);
    return 0;
  }
}
