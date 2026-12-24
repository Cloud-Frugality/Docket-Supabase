// Per-user token bucket for the expensive endpoints. State lives in
// public.rate_limit_buckets and the take is one atomic RPC, so concurrent
// isolates can't double-spend. Import-free so the tests run this file.

import type { ServiceClient } from "./service-client.ts";

/** True when the caller may proceed; false means serve a 429. Fails open on
 *  an RPC error: for an internal tool, availability beats a throttle, and the
 *  error is logged. */
export async function takeRateLimitToken(
  serviceClient: Pick<ServiceClient, "rpc">,
  key: string,
  capacity: number,
  refillPerSec: number,
): Promise<boolean> {
  const { data, error } = await serviceClient.rpc("rate_limit_take", {
    p_key: key,
    p_capacity: capacity,
    p_refill_per_sec: refillPerSec,
  });
  if (error) {
    console.error("rate_limit_take failed:", error.message ?? error);
    return true;
  }
  return data === true;
}

// Reads have their own buckets, apart from changes and generous: someone
// working by hand never empties one, a script pulling everything does.

/** How many files one person may fetch in an hour. A whole client is more than this; a day's work is not. */
export const DOWNLOADS_AN_HOUR = 1000;

/**
 * One token for a download link: a burst of 300, then 5 a second, and no more
 * than DOWNLOADS_AN_HOUR in any hour. The first refusal at the hourly ceiling
 * calls `onCeiling`, once an hour, so it can be written down for the admins.
 */
export async function takeDownloadToken(
  serviceClient: Pick<ServiceClient, "rpc">,
  callerId: string,
  onCeiling?: () => Promise<void>,
): Promise<boolean> {
  if (!(await takeRateLimitToken(serviceClient, `download:${callerId}`, 300, 5))) return false;
  if (await takeRateLimitToken(serviceClient, `download-hour:${callerId}`, DOWNLOADS_AN_HOUR, DOWNLOADS_AN_HOUR / 3600)) return true;
  if (onCeiling && await takeRateLimitToken(serviceClient, `download-flag:${callerId}`, 1, 1 / 3600)) await onCeiling();
  return false;
}

/** One token for a read that walks the whole register: a burst of 60, then 2 a second. */
export function takeHeavyReadToken(serviceClient: Pick<ServiceClient, "rpc">, callerId: string): Promise<boolean> {
  return takeRateLimitToken(serviceClient, `read:${callerId}`, 60, 2);
}

/** The most crash reports one person's Docket may send in a day: enough to see what is wrong, not to bury everyone else's. */
export const CRASHES_A_DAY = 100;

/** One token for anything an assistant reads: a burst of 60, then 1 a second, apart from the person's own reads. */
export function takeAssistantReadToken(serviceClient: Pick<ServiceClient, "rpc">, callerId: string): Promise<boolean> {
  return takeRateLimitToken(serviceClient, `assistant-read:${callerId}`, 60, 1);
}

/**
 * One token for a bulk upload request (up to 100 files each), apart from the
 * one-at-a-time changes: a burst of 20, then 1 a second.
 */
export function takeBulkToken(serviceClient: Pick<ServiceClient, "rpc">, callerId: string): Promise<boolean> {
  return takeRateLimitToken(serviceClient, `bulk:${callerId}`, 20, 1);
}

/** The requests that take a bulk token instead of the usual one. */
export const BULK_ACTIONS: readonly string[] = ["register_documents", "document_upload_urls"];

/** The standard refusal payload for a rate-limited caller. */
export const RATE_LIMIT_RESPONSE = {
  status: 429,
  error: "Too many requests. Give it a moment and try again.",
} as const;
