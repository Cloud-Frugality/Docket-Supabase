import { createClient } from "https://esm.sh/@supabase/supabase-js@2.111.0";
import { getEnvVars } from "../_shared/env.ts";
import { settleUnchecked, sweepBin, sweepCheckouts, sweepOrphans, TRIM_BATCH, trimHistory } from "../_shared/bin-sweep.ts";
import { cronAuthorized } from "../_shared/cron-auth.ts";
import { recordStorage } from "../_shared/storage-night.ts";
import { WORK_BUDGET_MS } from "../_shared/jobs.ts";
import type { ServiceClient } from "../_shared/service-client.ts";

// Unfiled uploads go a batch at a time for this long a night, so one run never holds a request open
// and a pile of them is still worked off in a few nights.
const ORPHAN_BUDGET_MS = 40_000;
// The same for the history trim: a backlog is worked off over a few nights.
const MAX_TRIM_PASSES = 10;

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

/**
 * The nightly clean-up, called by the database's scheduler and by nobody
 * else: the recycle bin, then uploads that were never filed, lapsed
 * check-outs, and the history that is only kept so long; last, the day's
 * storage is counted (storage-night.ts). There is no
 * signed-in caller, so it is let in by a shared secret (CRON_SECRET) instead
 * of a user's token, and deployed without the gateway's JWT check for the
 * same reason. It takes no input.
 */
Deno.serve(async (request) => {
  if (request.method !== "POST") return json({ error: "Method not allowed." }, 405);
  if (!cronAuthorized(request.headers.get("x-cron-secret"), Deno.env.get("CRON_SECRET"))) {
    return json({ error: "Not authorised." }, 401);
  }
  const env = getEnvVars();
  if ("error" in env) return json({ error: env.error }, env.status);

  const serviceClient = createClient(env.supabaseUrl, env.secretKey, {
    auth: { autoRefreshToken: false, persistSession: false },
  }) as ServiceClient;
  // The bin is emptied a batch at a time for about 40 seconds; a very full one is finished over a few nights.
  const deadline = Date.now() + WORK_BUDGET_MS;
  let deleted = 0;
  while (Date.now() < deadline) {
    const count = await sweepBin(serviceClient);
    if (count === 0) break;
    deleted += count;
  }
  console.log("recycle bin sweep deleted", deleted);
  let unfiled = 0;
  const orphansUntil = Date.now() + ORPHAN_BUDGET_MS;
  while (Date.now() < orphansUntil) {
    const count = await sweepOrphans(serviceClient, new Date());
    // Nothing went: none are left, or they could not be removed and trying again won't help.
    if (count === 0) break;
    unfiled += count;
  }
  console.log("unfiled upload sweep removed", unfiled);
  // Files of a bulk upload whose check was given up on are settled, so none waits for good.
  let unchecked = 0;
  for (let pass = 0; pass < 10; pass++) {
    const count = await settleUnchecked(serviceClient);
    unchecked += count;
    if (count < 200) break;
  }
  console.log("unchecked uploads settled", unchecked);
  const checkouts = await sweepCheckouts(serviceClient, new Date());
  console.log("lapsed check-outs cleared", checkouts);
  const trimmed = { opened: 0, syncLog: 0, rateLimits: 0 };
  for (let pass = 0; pass < MAX_TRIM_PASSES; pass++) {
    const went = await trimHistory(serviceClient);
    trimmed.opened += went.opened;
    trimmed.syncLog += went.syncLog;
    trimmed.rateLimits += went.rateLimits;
    // A short batch means that was the last of it.
    if (went.opened < TRIM_BATCH && went.syncLog < TRIM_BATCH) break;
  }
  console.log("history trimmed", JSON.stringify(trimmed));
  // Last, once the bin and unfiled uploads are gone, so the day's count is what stays stored.
  let storage: Record<string, unknown> | null = null;
  try {
    storage = await recordStorage(serviceClient, new Date());
    console.log("storage counted", JSON.stringify(storage));
  } catch (storageError) {
    console.error("storage count:", storageError instanceof Error ? storageError.message : storageError);
  }
  return json({ deleted, unfiled, unchecked, checkouts, trimmed, storage });
});
