import { createClient } from "https://esm.sh/@supabase/supabase-js@2.111.0";
import { getEnvVars } from "../_shared/env.ts";
import { cronAuthorized } from "../_shared/cron-auth.ts";
import { WORK_BUDGET_MS } from "../_shared/jobs.ts";
import { workQueue } from "../_shared/job-runs.ts";
import { settleUnchecked } from "../_shared/bin-sweep.ts";
import type { ServiceClient } from "../_shared/service-client.ts";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

/**
 * Works off the background jobs: big deletes, batches over hundreds of files
 * and the checks on bulk uploads. The database calls it every minute while a
 * job waits, and nobody else does: like bin_sweep it has no signed-in caller,
 * so it is let in by the shared secret (CRON_SECRET) and deployed without the
 * gateway's JWT check. Each run works for about 40 seconds, giving each waiting
 * job a turn of a few seconds, the one worked on longest ago first, and leaves
 * the rest to the next run.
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
  const worked = await workQueue(serviceClient, Date.now() + WORK_BUDGET_MS);
  // A bulk upload whose check was given up on (its worker died three times) leaves no file waiting for good.
  const unchecked = await settleUnchecked(serviceClient);
  if (unchecked > 0) console.log("unchecked uploads settled", unchecked);
  console.log("jobs worked on", worked);
  return json({ jobs: worked });
});
