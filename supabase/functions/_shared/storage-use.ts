import type { ServiceClient } from "./service-client.ts";
import { downloadPurpose, mayAdd, STORAGE_FULL_CODE, type StorageFacts } from "./storage-rules.ts";

/** Where storage stands now, from the database. Throws on a database error. */
export async function readStorageFacts(serviceClient: ServiceClient): Promise<StorageFacts & Record<string, unknown>> {
  const { data, error } = await serviceClient.rpc("storage_facts");
  if (error) throw error;
  const row = (data ?? {}) as Record<string, unknown>;
  return {
    ...row,
    used: Number(row.used ?? 0),
    people: Number(row.people ?? 0),
    perPersonGb: typeof row.perPersonGb === "number" ? row.perPersonGb : null,
    adjustGb: Number(row.adjustGb ?? 0),
    extraOn: row.extraOn === true,
    extraMaxGb: Number(row.extraMaxGb ?? 0),
    fullSince: typeof row.fullSince === "string" ? row.fullSince : null,
  };
}

/**
 * Why `adding` bytes may not go in, or null when they may. The first upload over the limit starts the grace
 * period. A database error lets the upload through: storage is billed, never lost, and a refusal here would stop
 * everyone's work.
 */
export async function storageRefusal(serviceClient: ServiceClient, adding: number): Promise<{ error: string; code: string } | null> {
  try {
    const verdict = mayAdd(await readStorageFacts(serviceClient), adding, new Date());
    if (!verdict.ok) return { error: verdict.error, code: STORAGE_FULL_CODE };
    if (verdict.startsGrace) {
      const { error } = await serviceClient.rpc("start_storage_grace");
      if (error) throw error;
    }
    return null;
  } catch (error) {
    console.error("storage check:", (error as { message?: string }).message ?? error);
    return null;
  }
}

/** Notes a download link given out, and the size it leads to. Never fails the download. */
export async function countDownload(serviceClient: ServiceClient, purpose: unknown, bytes: unknown): Promise<void> {
  const { error } = await serviceClient.rpc("count_download", { p_purpose: downloadPurpose(purpose), p_bytes: Number(bytes ?? 0) || 0 });
  if (error) console.error("count download:", error.message ?? error);
}
