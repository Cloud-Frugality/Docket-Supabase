import type { ServiceClient } from "./service-client.ts";
import { binCutoff } from "./document-rules.ts";
import { logDocumentEvent } from "./document-events-log.ts";
import { checkoutCutoff } from "./document-checkout.ts";

// Where removed files live, and the bucket their bytes are in.
// `held` reads the hold on the place above each file, so one under a held
// client or engagement is left out at the query.
const BIN_TABLES = [
  { table: "client_documents", bucket: "client-documents", record: "client", held: "clients!inner(on_hold)", holds: ["clients.on_hold"] },
  {
    table: "engagement_documents",
    bucket: "engagement-documents",
    record: "engagement",
    held: "engagements!inner(on_hold, clients!inner(on_hold))",
    holds: ["engagements.on_hold", "engagements.clients.on_hold"],
  },
] as const;

/** Files deleted per table on one pass. */
const BATCH = 50;

/**
 * Deletes for good the removed files that have been in the recycle bin longer
 * than the organisation keeps them, one batch at a time. A file on hold or
 * still retained is left, however long it has been there, and so is every
 * file of a client or engagement that is on hold. Returns how many
 * went, so the nightly job (bin_sweep) knows when it is done; a failure is
 * logged and counts as none.
 */
export async function sweepBin(serviceClient: ServiceClient, today: string): Promise<number> {
  let deleted = 0;
  try {
    const { data: org, error: orgError } = await serviceClient
      .from("organisations").select("bin_retention_days").order("created_at").limit(1).single();
    if (orgError) throw orgError;
    const days = typeof org.bin_retention_days === "number" ? org.bin_retention_days : null;
    if (!days) return 0;
    const cutoff = binCutoff(new Date(), days);
    for (const { table, bucket, record, held, holds } of BIN_TABLES) {
      let query = serviceClient
        .from(table)
        .select(`id, storage_path, family_id, file_name, ${held}`)
        .lt("archived_at", cutoff)
        .eq("on_hold", false)
        .or(`retain_until.is.null,retain_until.lte.${today}`);
      for (const hold of holds) query = query.eq(hold, false);
      const { data, error } = await query.order("archived_at").limit(BATCH);
      if (error) throw error;
      if (!data || data.length === 0) continue;
      // Rows first: a leftover object is invisible, a row pointing at nothing is a broken download.
      const { error: deleteError } = await serviceClient.from(table).delete().in("id", data.map((d: Record<string, unknown>) => d.id));
      if (deleteError) throw deleteError;
      const { error: storageError } = await serviceClient.storage.from(bucket).remove(data.map((d: Record<string, unknown>) => String(d.storage_path)));
      if (storageError) console.error(`recycle bin sweep: ${data.length} stored files left behind in ${bucket}`, storageError.message);
      // No actor: the history reads this as the automatic clean-up.
      for (const file of data) await logDocumentEvent(serviceClient, { ...file, record }, "deleted", null, `After ${days} days in the recycle bin`);
      deleted += data.length;
    }
  } catch (error) {
    console.error("recycle bin sweep", error);
  }
  return deleted;
}

// An upload is given a path before it is filed. One never filed (the app was
// closed, the file was refused) leaves an object no row names.
const UPLOAD_BUCKETS = ["client-documents", "engagement-documents", "feature-request-documents"] as const;
const UPLOAD_TABLES = ["client_documents", "engagement_documents", "feature_request_documents"] as const;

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
