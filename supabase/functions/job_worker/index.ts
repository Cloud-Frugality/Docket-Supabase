import { createClient } from "https://esm.sh/@supabase/supabase-js@2.111.0";
import { getEnvVars } from "../_shared/env.ts";
import { cronAuthorized } from "../_shared/cron-auth.ts";
import { WORK_BUDGET_MS } from "../_shared/jobs.ts";
import { workJob, type Job } from "../_shared/job-runs.ts";
import { settleUnchecked } from "../_shared/bin-sweep.ts";
import type { ServiceClient } from "../_shared/service-client.ts";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

/**
 * Works off the background jobs: big deletes, batches over hundreds of files
 * and the checks on bulk uploads. The database calls it every minute while a
 * job waits, and nobody else does: like bin_sweep it has no signed-in caller,
 * so it is let in by the shared secret (CRON_SECRET) and deployed without the
 * gateway's JWT check. Each run takes the oldest waiting job, works on it a
 * chunk at a time for about 40 seconds, and leaves the rest to the next run.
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
  const deadline = Date.now() + WORK_BUDGET_MS;
  const worked = new Set<string>();
  while (Date.now() < deadline) {
    // Claimed in the database, so two runs at once never work the same job.
    const { data, error } = await serviceClient.rpc("claim_job");
    if (error) {
      console.error("claim job", error.message);
      break;
    }
    const job = ((data ?? []) as Job[])[0];
    if (!job) break;
    // Already worked on in this run and put back for the next: put it back again and stop.
    if (worked.has(job.id)) {
      await serviceClient.from("jobs").update({ state: "queued" }).eq("id", job.id).eq("state", "running");
      break;
    }
    worked.add(job.id);
    await workJob(serviceClient, job, deadline);
  }
  // A bulk upload whose check was given up on (its worker died three times) leaves no file waiting for good.
  const unchecked = await settleUnchecked(serviceClient);
  if (unchecked > 0) console.log("unchecked uploads settled", unchecked);
  console.log("jobs worked on", worked.size);
  return json({ jobs: worked.size });
});
